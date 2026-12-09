import { useEffect, useMemo, useState } from "react"
import { supabase } from "../../lib/supabase"
import { useEmployees } from "../../hooks/useEmployees"
import { useEmployers } from "../../hooks/useEmployers"
import {
  todayKey, weekRangeOf, monthRangeOf, buildDaySummary, empresaDoVinculo,
  minutesToHHMM, monthLabelPt, weekdayAbbrev, formatTimeShort, isWeekend,
  limiteSemanalEstagioMinutos, resolveEmployeeForDay,
} from "../../lib/calculo"
import { exportEspelhoCSV, exportEspelhoXLSX, buildEspelhoWorkbook, downloadEspelhosZip } from "../../lib/export"
import { mapsLink, formatAltitude, linkNoTexto } from "../../lib/geo"
import Card from "../ui/Card"
import Select from "../ui/Select"
import TextField from "../ui/TextField"
import Button from "../ui/Button"
import Alert from "../ui/Alert"
import EspelhoPreview from "./EspelhoPreview"

function mapTreatmentRow(row) {
  return {
    kind: row.kind,
    motivoCategoria: row.motivo_categoria,
    motivo: row.motivo,
    tipoMarcacao: row.tipo_marcacao,
    horario: row.horario,
    percentualCarga: row.percentual_carga,
    minutosExtra: row.minutos_extra,
  }
}

function mapVigenciaRow(row) {
  return {
    cpf: row.cpf,
    vigenteDesde: row.vigente_desde,
    horasDiarias: row.horas_diarias,
    jornadaMensalHoras: row.jornada_mensal_horas,
    entradaPrevista: row.entrada_prevista,
    saidaPrevista: row.saida_prevista,
    intervaloMinutos: row.intervalo_minutos,
  }
}

export default function EspelhoTab() {
  const { employees } = useEmployees()
  const { employers } = useEmployers()

  const [cpf, setCpf] = useState("")
  const [reportTipo, setReportTipo] = useState("mensal")
  const [month, setMonth] = useState(todayKey().slice(0, 7))
  const [semanaRef, setSemanaRef] = useState(todayKey())
  // Guarda o resultado junto da chave (cpf+período) que o originou — permite derivar
  // "loading"/"dados atuais" sem precisar de um setState síncrono dentro do efeito de busca.
  const [periodData, setPeriodData] = useState({ key: "", punches: [], treatmentsByDay: {}, vigencias: [] })
  const [showPreview, setShowPreview] = useState(false)
  const [error, setError] = useState(null)

  const [bulkMonth, setBulkMonth] = useState(todayKey().slice(0, 7))
  const [bulkStatus, setBulkStatus] = useState(null)
  const [bulkError, setBulkError] = useState(null)

  const employee = employees.find((e) => e.cpf === cpf)
  const periodRange = useMemo(
    () => (reportTipo === "semanal" ? weekRangeOf(semanaRef) : monthRangeOf(month)),
    [reportTipo, semanaRef, month]
  )
  const periodKey = cpf ? `${cpf}:${periodRange.start}:${periodRange.end}` : ""

  useEffect(() => {
    if (!cpf) return
    let cancelled = false
    const { start, end } = periodRange
    Promise.all([
      supabase.from("punches").select("*").eq("cpf", cpf)
        .gte("time", `${start}T00:00:00`).lte("time", `${end}T23:59:59`).order("time"),
      supabase.from("treatments").select("*").eq("cpf", cpf)
        .gte("date", start).lte("date", end),
      supabase.from("regime_vigencias").select("*").eq("cpf", cpf),
    ]).then(([{ data: punchRows, error: pErr }, { data: treatRows, error: tErr }, { data: vigRows, error: vErr }]) => {
      if (cancelled) return
      if (pErr || tErr || vErr) {
        setError((pErr || tErr || vErr).message)
        return
      }
      const treatmentsByDay = {}
      ;(treatRows || []).forEach((row) => {
        treatmentsByDay[row.date] = [...(treatmentsByDay[row.date] || []), mapTreatmentRow(row)]
      })
      setPeriodData({
        key: periodKey, punches: punchRows || [], treatmentsByDay,
        vigencias: (vigRows || []).map(mapVigenciaRow),
      })
      setError(null)
    })
    return () => { cancelled = true }
  }, [cpf, periodRange, periodKey])

  const loading = Boolean(cpf) && periodData.key !== periodKey
  const punches = useMemo(
    () => (periodData.key === periodKey ? periodData.punches : []),
    [periodData, periodKey]
  )
  const treatmentsByDay = useMemo(
    () => (periodData.key === periodKey ? periodData.treatmentsByDay : {}),
    [periodData, periodKey]
  )
  const vigencias = useMemo(
    () => (periodData.key === periodKey ? periodData.vigencias : []),
    [periodData, periodKey]
  )

  const byDay = useMemo(() => {
    const map = {}
    const { start, end } = periodRange
    const cursor = new Date(`${start}T00:00:00`)
    const endDate = new Date(`${end}T00:00:00`)
    while (cursor <= endDate) {
      map[todayKey(cursor)] = []
      cursor.setDate(cursor.getDate() + 1)
    }
    punches.forEach((p) => {
      const dk = todayKey(new Date(p.time))
      if (!map[dk]) map[dk] = []
      map[dk].push(p)
    })
    return map
  }, [punches, periodRange])

  const summaries = useMemo(() => {
    if (!employee) return {}
    const out = {}
    Object.keys(byDay).forEach((day) => {
      const employeeDoDia = resolveEmployeeForDay(employee, vigencias, day)
      out[day] = buildDaySummary(day, byDay[day], treatmentsByDay[day] || [], employeeDoDia)
    })
    return out
  }, [byDay, treatmentsByDay, employee, vigencias])

  const periodTargetMinutes = useMemo(() => {
    if (!employee) return 0
    if (reportTipo === "mensal") return (Number(employee.jornadaMensalHoras) || 0) * 60
    return (Number(employee.horasDiarias) || 0) * 5 * 60
  }, [employee, reportTipo])

  // Soma o saldo já ajustado (pós-tolerância) de cada dia — a tolerância do art. 58 §1º da
  // CLT vale por dia, então não dá pra derivar o saldo do período comparando só o total
  // bruto trabalhado contra a meta do período (isso perderia o perdão diário de cada dia
  // dentro da tolerância, e também misturaria dias positivos com negativos).
  // Usa minutesCreditadas (não minutes) pro total: um dia abonado credita a carga cheia no
  // total do período, mesmo mostrando só o que foi realmente batido na linha daquele dia.
  const totalWorked = useMemo(() => Object.values(summaries).reduce((acc, s) => acc + s.minutesCreditadas, 0), [summaries])
  const totalBalance = useMemo(() => Object.values(summaries).reduce((acc, s) => acc + s.balance, 0), [summaries])
  const totalPositivas = useMemo(
    () => Object.values(summaries).reduce((acc, s) => acc + (s.balance > 0 ? s.balance : 0), 0),
    [summaries]
  )
  const totalNegativas = useMemo(
    () => Object.values(summaries).reduce((acc, s) => acc + (s.balance < 0 ? -s.balance : 0), 0),
    [summaries]
  )
  // Só entram no alerta os dias úteis, já ocorridos, sem nenhum registro — fim de semana e
  // dias futuros têm explicação própria (folga e "ainda não ocorreu"), não precisam de alerta.
  const hoje = todayKey()
  const diasSemRegistro = useMemo(
    () => Object.keys(summaries).filter((d) => summaries[d].semRegistro && d <= hoje && !isWeekend(d)).sort(),
    [summaries, hoje]
  )

  // Limite semanal do estágio (art. 10 Lei 11.788/2008) — agrupa os dias já ocorridos por
  // semana (segunda a domingo) e soma o trabalhado de verdade, comparando com o teto contratado.
  // Vale tanto na visão mensal quanto semanal, já que uma semana "estourada" pode passar
  // despercebida olhando só o mês inteiro.
  const semanasExcedidasEstagio = useMemo(() => {
    if (!employee) return []
    const limite = limiteSemanalEstagioMinutos(employee)
    if (!limite) return []
    const porSemana = {}
    Object.keys(summaries).forEach((day) => {
      if (day > hoje) return
      const { start } = weekRangeOf(day)
      porSemana[start] = (porSemana[start] || 0) + summaries[day].minutes
    })
    return Object.entries(porSemana)
      .filter(([, minutos]) => minutos > limite)
      .map(([semanaInicio, minutos]) => ({ semanaInicio, minutos, excedente: minutos - limite }))
      .sort((a, b) => a.semanaInicio.localeCompare(b.semanaInicio))
  }, [summaries, employee, hoje])

  function exportParams() {
    return {
      employee, empresa: empresaDoVinculo(employers, employee.vinculo), reportTipo, periodRange,
      espelhoMonth: month, summaries, periodTargetMinutes, totalWorked, totalPositivas, totalNegativas, diasSemRegistro,
    }
  }

  // Gera a planilha mensal de todo mundo de uma vez (menos usuários de teste, identificados
  // pelo nome) e empacota tudo num único .zip — evita ter que gerar funcionário por
  // funcionário na mão todo mês.
  async function handleGerarTodos() {
    setBulkError(null)
    const alvo = employees.filter((e) => e.ativo !== false && !e.nome.toLowerCase().includes("teste"))
    if (alvo.length === 0) {
      setBulkError("Nenhum funcionário elegível encontrado (todos ativos foram identificados como teste).")
      return
    }
    const { start, end } = monthRangeOf(bulkMonth)
    setBulkStatus({ atual: 0, total: alvo.length, nome: "" })

    const diasDoMes = []
    {
      const cursor = new Date(`${start}T00:00:00`)
      const endDate = new Date(`${end}T00:00:00`)
      while (cursor <= endDate) {
        diasDoMes.push(todayKey(cursor))
        cursor.setDate(cursor.getDate() + 1)
      }
    }

    const entries = []
    for (let i = 0; i < alvo.length; i++) {
      const emp = alvo[i]
      setBulkStatus({ atual: i + 1, total: alvo.length, nome: emp.nome })

      const [{ data: punchRows, error: pErr }, { data: treatRows, error: tErr }, { data: vigRows, error: vErr }] = await Promise.all([
        supabase.from("punches").select("*").eq("cpf", emp.cpf)
          .gte("time", `${start}T00:00:00`).lte("time", `${end}T23:59:59`).order("time"),
        supabase.from("treatments").select("*").eq("cpf", emp.cpf)
          .gte("date", start).lte("date", end),
        supabase.from("regime_vigencias").select("*").eq("cpf", emp.cpf),
      ])
      if (pErr || tErr || vErr) {
        setBulkError(`Erro ao buscar dados de ${emp.nome}: ${(pErr || tErr || vErr).message}`)
        setBulkStatus(null)
        return
      }

      const treatmentsByDay = {}
      ;(treatRows || []).forEach((row) => {
        treatmentsByDay[row.date] = [...(treatmentsByDay[row.date] || []), mapTreatmentRow(row)]
      })
      const vigenciasEmp = (vigRows || []).map(mapVigenciaRow)
      const byDayEmp = {}
      diasDoMes.forEach((day) => { byDayEmp[day] = [] })
      ;(punchRows || []).forEach((p) => {
        const dk = todayKey(new Date(p.time))
        if (!byDayEmp[dk]) byDayEmp[dk] = []
        byDayEmp[dk].push(p)
      })

      const summariesEmp = {}
      diasDoMes.forEach((day) => {
        const empDoDia = resolveEmployeeForDay(emp, vigenciasEmp, day)
        summariesEmp[day] = buildDaySummary(day, byDayEmp[day], treatmentsByDay[day] || [], empDoDia)
      })
      const totalWorkedEmp = Object.values(summariesEmp).reduce((acc, s) => acc + s.minutesCreditadas, 0)
      const totalPositivasEmp = Object.values(summariesEmp).reduce((acc, s) => acc + (s.balance > 0 ? s.balance : 0), 0)
      const totalNegativasEmp = Object.values(summariesEmp).reduce((acc, s) => acc + (s.balance < 0 ? -s.balance : 0), 0)

      const buffer = await buildEspelhoWorkbook({
        employee: emp, empresa: empresaDoVinculo(employers, emp.vinculo), reportTipo: "mensal",
        periodRange: { start, end }, summaries: summariesEmp,
        totalWorked: totalWorkedEmp, totalPositivas: totalPositivasEmp, totalNegativas: totalNegativasEmp,
      })
      entries.push({ filename: `folha-ponto-${emp.nome.replace(/\s+/g, "_")}-mensal-${bulkMonth}.xlsx`, buffer })
    }

    await downloadEspelhosZip(entries, `planilhas-${bulkMonth}.zip`)
    setBulkStatus(null)
  }

  return (
    <div className="space-y-6">
      {error && <Alert tone="error">{error}</Alert>}
      {bulkError && <Alert tone="error">{bulkError}</Alert>}

      <Card>
        <h3 className="mb-1 text-base font-semibold text-neutral-900">Gerar planilhas do mês (todos de uma vez)</h3>
        <p className="mb-4 text-xs text-neutral-500">
          Gera a planilha mensal de cada funcionário ativo e baixa tudo junto num único arquivo .zip.
          Funcionários com "teste" no nome são ignorados automaticamente.
        </p>
        <div className="flex flex-wrap items-end gap-4">
          <TextField
            label="Mês" type="month" value={bulkMonth} onChange={(e) => setBulkMonth(e.target.value)}
            disabled={Boolean(bulkStatus)}
          />
          <Button onClick={handleGerarTodos} disabled={Boolean(bulkStatus)}>
            {bulkStatus ? `Gerando… (${bulkStatus.atual}/${bulkStatus.total}${bulkStatus.nome ? ` — ${bulkStatus.nome}` : ""})` : "Gerar planilhas de todos (.zip)"}
          </Button>
        </div>
      </Card>

      <Card>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
          <Select label="Funcionário" value={cpf} onChange={(e) => setCpf(e.target.value)} className="sm:col-span-2">
            <option value="">Selecione</option>
            {employees.map((e) => <option key={e.cpf} value={e.cpf}>{e.nome}</option>)}
          </Select>
          <Select label="Período" value={reportTipo} onChange={(e) => setReportTipo(e.target.value)}>
            <option value="mensal">Mensal</option>
            <option value="semanal">Semanal</option>
          </Select>
          {reportTipo === "mensal" ? (
            <TextField label="Mês" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
          ) : (
            <TextField label="Semana de" type="date" value={semanaRef} onChange={(e) => setSemanaRef(e.target.value)} />
          )}
        </div>
      </Card>

      {!cpf ? (
        <p className="text-sm text-neutral-500">Selecione um funcionário para ver o espelho de ponto.</p>
      ) : loading ? (
        <p className="text-sm text-neutral-500">Carregando…</p>
      ) : (
        <>
          {semanasExcedidasEstagio.length > 0 && (
            <Alert tone="error">
              ⚠ Limite semanal de estágio ultrapassado (art. 10 Lei 11.788/2008) — risco de caracterização de
              vínculo empregatício:
              <ul className="mt-1 list-disc pl-5">
                {semanasExcedidasEstagio.map((s) => (
                  <li key={s.semanaInicio}>
                    Semana de {s.semanaInicio}: {minutesToHHMM(s.minutos)} trabalhado
                    (excedeu em {minutesToHHMM(s.excedente)})
                  </li>
                ))}
              </ul>
            </Alert>
          )}
          <Card>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm text-neutral-500">
                {reportTipo === "mensal" ? monthLabelPt(month) : `${periodRange.start} a ${periodRange.end}`}
              </p>
              <p className="text-lg font-semibold text-neutral-900">
                Saldo do período:{" "}
                <span className={totalBalance < 0 ? "text-red-600" : "text-emerald-600"}>
                  {minutesToHHMM(totalBalance)}
                </span>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="secondary" onClick={() => setShowPreview((v) => !v)}>
                {showPreview ? "Ocultar prévia" : "Pré-visualizar planilha"}
              </Button>
              <Button onClick={() => exportEspelhoXLSX(exportParams())}>Baixar planilha (Excel)</Button>
              <button
                onClick={() => exportEspelhoCSV(exportParams())}
                className="text-xs text-neutral-500 underline hover:text-neutral-700"
              >
                exportar dados brutos em .csv
              </button>
            </div>
          </div>

          {showPreview && (
            <div className="mb-6">
              <p className="mb-2 text-xs text-neutral-500">
                Prévia de como a planilha (Excel) vai sair — não precisa baixar pra conferir.
              </p>
              <EspelhoPreview
                employee={employee}
                empresa={empresaDoVinculo(employers, employee.vinculo)}
                periodoCurto={`${periodRange.start} a ${periodRange.end}`}
                summaries={summaries}
                totalWorked={totalWorked}
                totalPositivas={totalPositivas}
                totalNegativas={totalNegativas}
              />
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-neutral-200 text-neutral-500">
                  <th className="py-2 pr-3 font-medium">Data</th>
                  <th className="py-2 pr-3 font-medium">Marcações</th>
                  <th className="py-2 pr-3 font-medium">Trabalhado</th>
                  <th className="py-2 pr-3 font-medium">Saldo</th>
                  <th className="py-2 pr-3 font-medium">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {Object.keys(summaries).sort().map((day) => {
                  const s = summaries[day]
                  const futuro = day > hoje
                  const semRegistroFimDeSemana = s.status === "sem_registro" && isWeekend(day) && !futuro
                  const semHoras = s.status === "sem_registro" || s.status === "incompleto" || futuro
                  return (
                    <tr key={day}>
                      <td className="py-2 pr-3 text-neutral-900">
                        {weekdayAbbrev(day)} {day.slice(8, 10)}/{day.slice(5, 7)}
                      </td>
                      <td className="py-2 pr-3 text-neutral-600">
                        {futuro || s.merged.length === 0 ? "—" : (
                          <span className="inline-flex flex-wrap items-center gap-x-1">
                            {s.merged.map((p, i) => {
                              // Marcação incluída pelo admin não tem coordenadas: o 📍 abre o link
                              // de local que ele tenha colado no motivo, se houver.
                              const linkIncluido = p.incluida ? linkNoTexto(p.motivo) : null
                              const link = mapsLink(p.latitude, p.longitude) || linkIncluido
                              const altitude = formatAltitude(p.altitude)
                              return (
                                <span key={p.id ?? i} className="inline-flex items-center">
                                  {i > 0 && <span className="mr-1 text-neutral-300">·</span>}
                                  {formatTimeShort(p.time)}
                                  {link && (
                                    <a
                                      href={link} target="_blank" rel="noreferrer"
                                      title={altitude ? `Ver localização dessa marcação (${altitude})` : "Ver localização dessa marcação"}
                                      className="ml-0.5 text-brand-600 hover:underline"
                                    >
                                      📍
                                    </a>
                                  )}
                                </span>
                              )
                            })}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-neutral-600">
                        {semHoras ? "—" : minutesToHHMM(s.minutes)}
                      </td>
                      <td className={`py-2 pr-3 font-medium ${s.balance < 0 ? "text-red-600" : s.balance > 0 ? "text-emerald-600" : "text-neutral-500"}`}>
                        {semHoras ? "—" : minutesToHHMM(s.balance)}
                      </td>
                      <td className="py-2 pr-3">
                        {s.homeOfficeAplicado && (
                          <span
                            title={s.homeOfficeMotivo || "Dia marcado como home office"}
                            className="mr-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700"
                          >
                            🏠 Home office
                          </span>
                        )}
                        {s.status === "abonado" && (
                          <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700">Abonado</span>
                        )}
                        {s.status === "falta_injustificada" && (
                          <span
                            title="Falta sem justificativa — dia integral descontado do saldo"
                            className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700"
                          >
                            Falta não justificada
                          </span>
                        )}
                        {futuro && (
                          <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-500">Ainda não ocorreu</span>
                        )}
                        {!futuro && semRegistroFimDeSemana && (
                          <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-500">Fim de semana</span>
                        )}
                        {!futuro && s.status === "sem_registro" && !semRegistroFimDeSemana && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">Sem registro</span>
                        )}
                        {!futuro && s.status === "incompleto" && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">Incompleto</span>
                        )}
                        {s.status === "normal" && s.cargaReduzidaAplicada && (
                          <span className="mr-1 rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700">
                            Carga reduzida ({s.percentualCarga}%)
                          </span>
                        )}
                        {s.status === "normal" && (s.horaExtraManualMinutos > 0 || (s.semJornadaPrevista && s.merged.length > 0)) && (
                          <span
                            title={[
                              s.semJornadaPrevista && s.merged.length > 0
                                ? (s.fimDeSemana ? "Trabalho em fim de semana — dia sem jornada prevista, tudo conta como hora positiva" : "Dia sem jornada prevista — tudo conta como hora positiva")
                                : null,
                              s.horaExtraManualMinutos > 0 ? `Hora extra lançada: +${minutesToHHMM(s.horaExtraManualMinutos)}` : null,
                              s.horaExtraMotivo || null,
                            ].filter(Boolean).join(" · ")}
                            className="mr-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700"
                          >
                            Hora extra{s.horaExtraManualMinutos > 0 ? ` (+${minutesToHHMM(s.horaExtraManualMinutos)} lançada)` : ""}
                          </span>
                        )}
                        {s.status === "normal" && s.toleranciaAplicada && (
                          <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-600">Tolerância aplicada</span>
                        )}
                        {s.status === "normal" && s.riscoJornadaEstagio && (
                          <span
                            title="Estagiário além da carga contratada — risco de caracterizar vínculo empregatício (art. 3º §2º Lei 11.788/2008)"
                            className="ml-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700"
                          >
                            ⚠ Jornada de estágio excedida
                          </span>
                        )}
                        {s.status === "normal" && s.horaExtraAcimaDoLimite && (
                          <span
                            title="Mais de 2h extras no dia — só permitido em casos excepcionais (art. 61 CLT)"
                            className="ml-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700"
                          >
                            ⚠ Hora extra acima de 2h/dia
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {diasSemRegistro.length > 0 && (
            <p className="mt-4 text-xs text-amber-700">
              Dias sem nenhum registro (verificar se é folga/DSR ou falta não justificada): {diasSemRegistro.join(", ")}
            </p>
          )}
          </Card>
        </>
      )}
    </div>
  )
}
