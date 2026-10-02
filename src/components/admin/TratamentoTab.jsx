import { useEffect, useState } from "react"
import { supabase } from "../../lib/supabase"
import { useEmployees } from "../../hooks/useEmployees"
import {
  todayKey, sha256, FALTA_MOTIVOS, FALTA_NAO_JUSTIFICADA, PUNCH_TYPES, punchTypesForEmployee, formatDateTime,
  HORA_EXTRA_KIND, parseHHMMToMinutes, minutesToHHMM, isWeekend,
} from "../../lib/calculo"
import { mapsLink, formatAltitude } from "../../lib/geo"
import Card from "../ui/Card"
import Select from "../ui/Select"
import TextField from "../ui/TextField"
import Button from "../ui/Button"
import Alert from "../ui/Alert"

export default function TratamentoTab() {
  const { employees } = useEmployees()
  const [cpf, setCpf] = useState("")
  const [date, setDate] = useState(todayKey())
  const [lancamentoTipo, setLancamentoTipo] = useState("falta")
  const [motivoFalta, setMotivoFalta] = useState(FALTA_MOTIVOS[0])
  const [percentualCarga, setPercentualCarga] = useState("")
  const [horaExtraQtd, setHoraExtraQtd] = useState("")
  const [motivo, setMotivo] = useState("")
  // Guarda os itens junto da chave (cpf+data) que os originou — permite derivar a lista
  // atual sem precisar de um setState síncrono dentro do efeito de busca.
  const [existingState, setExistingState] = useState({ key: "", items: [] })
  const [punchesState, setPunchesState] = useState({ key: "", items: [] })
  const [editingPunchId, setEditingPunchId] = useState(null)
  const [editPunchTime, setEditPunchTime] = useState("")
  const [addType, setAddType] = useState(PUNCH_TYPES[0])
  const [addTime, setAddTime] = useState("")
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const entryKey = cpf ? `${cpf}:${date}` : ""
  const existing = existingState.key === entryKey ? existingState.items : []
  const dayPunches = punchesState.key === entryKey ? punchesState.items : []
  const selectedEmployee = employees.find((e) => e.cpf === cpf)
  // punchTypesForEmployee espera camelCase — "existing" vem direto do banco em snake_case.
  const tratamentosDoDia = existing.map((t) => ({ kind: t.kind, percentualCarga: t.percentual_carga }))
  const tiposDisponiveis = punchTypesForEmployee(selectedEmployee, tratamentosDoDia)
  // Se o funcionário selecionado mudar pra um regime sem intervalo, "Início/Fim do intervalo"
  // deixam de ser opções válidas — cai pro primeiro tipo disponível em vez de manter escondido.
  const effectiveAddType = tiposDisponiveis.includes(addType) ? addType : tiposDisponiveis[0]

  useEffect(() => {
    if (!cpf) return
    let cancelled = false
    Promise.all([
      supabase.from("treatments").select("*").eq("cpf", cpf).eq("date", date).order("criado_em"),
      supabase.from("punches").select("*").eq("cpf", cpf)
        .gte("time", `${date}T00:00:00`).lte("time", `${date}T23:59:59`).order("time"),
    ]).then(([treatRes, punchRes]) => {
      if (cancelled) return
      if (treatRes.error || punchRes.error) {
        setError((treatRes.error || punchRes.error).message)
        return
      }
      setExistingState({ key: entryKey, items: treatRes.data || [] })
      setPunchesState({ key: entryKey, items: punchRes.data || [] })
    })
    return () => { cancelled = true }
  }, [cpf, date, entryKey])

  async function handleSubmitFalta(e) {
    e.preventDefault()
    if (!cpf) return setError("Selecione o funcionário.")

    let payload
    if (lancamentoTipo === "falta") {
      // Falta não justificada, por definição, não tem motivo pra registrar — só nas outras
      // categorias (que são todas justificativas) o campo é obrigatório.
      if (motivoFalta !== FALTA_NAO_JUSTIFICADA && !motivo.trim()) return setError("Informe o motivo da falta.")
      payload = { cpf, date, kind: "falta", motivo_categoria: motivoFalta, motivo: motivo.trim() || null }
    } else if (lancamentoTipo === "carga_reduzida") {
      // Percentual é opcional — se não informado, buildDaySummary() já assume 50% (metade da
      // jornada), o padrão mais comum pra redução por prova. Só valida quando preenchido.
      let pct = null
      if (percentualCarga.trim() !== "") {
        pct = Number(percentualCarga)
        if (!pct || pct <= 0 || pct >= 100) return setError("Se for informar o percentual, use um valor entre 1 e 99 (ou deixe em branco para o padrão de 50%).")
      }
      payload = { cpf, date, kind: "carga_reduzida", percentual_carga: pct, motivo: motivo.trim() }
    } else if (lancamentoTipo === HORA_EXTRA_KIND) {
      // Quantidade é opcional: preenchida, soma aquelas horas como positivas no dia (com ou sem
      // marcação batida); em branco, o dia inteiro fica sem meta e tudo o que foi batido conta
      // como hora extra (ex.: feriado trabalhado). Não depende da carga horária do funcionário.
      let minutosExtra = null
      if (horaExtraQtd.trim() !== "") {
        minutosExtra = parseHHMMToMinutes(horaExtraQtd)
        if (!minutosExtra || minutosExtra <= 0) return setError("Informe a quantidade de hora extra no formato HH:MM (ex.: 02:30), ou deixe em branco para considerar o dia inteiro como hora extra.")
        if (minutosExtra > 24 * 60) return setError("A quantidade de hora extra não pode passar de 24h num único dia.")
      }
      if (!motivo.trim()) return setError("Informe o motivo da hora extra.")
      payload = { cpf, date, kind: HORA_EXTRA_KIND, minutos_extra: minutosExtra, motivo: motivo.trim() }
    } else {
      payload = { cpf, date, kind: "home_office", motivo: motivo.trim() || null }
    }

    const { data, error } = await supabase.from("treatments").insert(payload).select().single()
    if (error) return setError(error.message)
    setExistingState({ key: entryKey, items: [...existing, data] })
    setMotivo("")
    setHoraExtraQtd("")
    setError(null)
    setNotice(
      lancamentoTipo === HORA_EXTRA_KIND
        ? (payload.minutos_extra
          ? `Hora extra salva — +${minutesToHHMM(payload.minutos_extra)} no saldo desse dia.`
          : "Hora extra salva — tudo o que for batido nesse dia conta como hora positiva.")
        : lancamentoTipo === "falta"
        ? (motivoFalta === FALTA_NAO_JUSTIFICADA ? "Falta não justificada lançada — o dia foi descontado do saldo." : "Falta abonada salva.")
        : lancamentoTipo === "carga_reduzida" ? "Carga reduzida salva."
        : "Home office salvo — o limitador de localização fica liberado nesse dia."
    )
    setTimeout(() => setNotice(null), 3000)
  }

  async function removeEntry(id) {
    const { error } = await supabase.from("treatments").delete().eq("id", id)
    if (error) return setError(error.message)
    setExistingState({ key: entryKey, items: existing.filter((t) => t.id !== id) })
  }

  function startEditPunch(p) {
    const d = new Date(p.time)
    setEditingPunchId(p.id)
    setEditPunchTime(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`)
  }

  async function saveEditPunch(p) {
    if (!editPunchTime) return setError("Informe o novo horário.")
    const newTime = new Date(`${date}T${editPunchTime}:00`).toISOString()
    // Recalcula o hash do comprovante com o novo horário — mantém os dois consistentes
    // entre si, mesmo sabendo que isso é uma correção administrativa, não a marcação original.
    const newHash = await sha256(`${p.nsr}|${p.cpf}|${p.type}|${newTime}`)
    // .select().single() confirma que o update de fato encontrou e alterou a linha (RLS ou um
    // id incorreto fariam o update afetar 0 linhas silenciosamente, sem gerar erro).
    const { data: updated, error } = await supabase
      .from("punches").update({ time: newTime, hash: newHash }).eq("id", p.id).select().single()
    if (error) return setError(error.message)
    if (!updated) return setError("A marcação não foi encontrada para atualizar (id inexistente ou sem permissão).")
    setPunchesState({
      key: entryKey,
      items: dayPunches
        .map((x) => (x.id === p.id ? updated : x))
        .sort((a, b) => new Date(a.time) - new Date(b.time)),
    })
    setEditingPunchId(null)
    setEditPunchTime("")
    setError(null)
    setNotice(`Horário atualizado para ${editPunchTime}.`)
    setTimeout(() => setNotice(null), 2500)
  }

  async function removePunch(id) {
    const { error } = await supabase.from("punches").delete().eq("id", id)
    if (error) return setError(error.message)
    setPunchesState({ key: entryKey, items: dayPunches.filter((p) => p.id !== id) })
  }

  async function addPunch() {
    if (!cpf) return setError("Selecione o funcionário.")
    if (!addTime) return setError("Informe o horário da marcação.")
    const time = new Date(`${date}T${addTime}:00`).toISOString()

    // Já existe uma marcação desse tipo nesse dia? Edita ela em vez de duplicar — um dia só
    // pode ter uma Entrada, um Início de intervalo, um Fim de intervalo e uma Saída.
    const existingPunch = dayPunches.find((p) => p.type === effectiveAddType)
    if (existingPunch) {
      const newHash = await sha256(`${existingPunch.nsr}|${cpf}|${effectiveAddType}|${time}`)
      const { data: updated, error } = await supabase
        .from("punches").update({ time, hash: newHash }).eq("id", existingPunch.id).select().single()
      if (error) return setError(error.message)
      setPunchesState({
        key: entryKey,
        items: dayPunches
          .map((x) => (x.id === existingPunch.id ? updated : x))
          .sort((a, b) => new Date(a.time) - new Date(b.time)),
      })
      setAddTime("")
      setError(null)
      setNotice(`Já existia uma marcação de "${effectiveAddType}" nesse dia — o horário foi atualizado para ${addTime}, sem duplicar.`)
      setTimeout(() => setNotice(null), 3500)
      return
    }

    const { data: counter } = await supabase.from("nsr_counter").select("*").single()
    const nextNsr = (counter?.valor || 0) + 1
    const hash = await sha256(`${nextNsr}|${cpf}|${effectiveAddType}|${time}`)
    const { data: inserted, error } = await supabase
      .from("punches").insert({ cpf, nsr: nextNsr, type: effectiveAddType, time, hash }).select().single()
    if (error) return setError(error.message)
    await supabase.from("nsr_counter").upsert({ id: 1, valor: nextNsr })
    setPunchesState({
      key: entryKey,
      items: [...dayPunches, inserted].sort((a, b) => new Date(a.time) - new Date(b.time)),
    })
    setAddTime("")
    setError(null)
    setNotice("Marcação adicionada.")
    setTimeout(() => setNotice(null), 2500)
  }

  return (
    <div className="space-y-6">
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}

      <Card>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Select label="Funcionário" value={cpf} onChange={(e) => setCpf(e.target.value)}>
            <option value="">Selecione</option>
            {employees.map((e) => <option key={e.cpf} value={e.cpf}>{e.nome}</option>)}
          </Select>
          <TextField label="Data" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </Card>

      {cpf && (
        <Card>
          <h3 className="mb-1 text-base font-semibold text-neutral-900">Marcações batidas em {date}</h3>
          <p className="mb-4 text-xs text-neutral-500">
            Essas são as marcações reais desse funcionário nesse dia. Corrija o horário de uma marcação com
            "Editar horário", ou adicione uma nova aqui embaixo se ele esqueceu de bater o ponto.
          </p>
          {dayPunches.length === 0 ? (
            <p className="text-sm text-neutral-500">Nenhuma marcação batida pelo funcionário nesse dia.</p>
          ) : (
            <ul className="mb-4 divide-y divide-neutral-100">
              {dayPunches.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <div>
                    <span className="text-neutral-900">{p.type}</span>
                    <p className="text-xs text-neutral-400">
                      IP: {p.ip || "indisponível"}
                      {mapsLink(p.latitude, p.longitude) && (
                        <>
                          {" · "}
                          <a href={mapsLink(p.latitude, p.longitude)} target="_blank" rel="noreferrer" className="text-brand-600 hover:underline">
                            Ver localização
                          </a>
                        </>
                      )}
                      {formatAltitude(p.altitude) && ` · ${formatAltitude(p.altitude)}`}
                    </p>
                  </div>
                  {editingPunchId === p.id ? (
                    <div className="flex items-center gap-2">
                      <TextField type="time" value={editPunchTime} onChange={(e) => setEditPunchTime(e.target.value)} className="w-28" />
                      <Button className="px-2 py-1 text-xs" onClick={() => saveEditPunch(p)}>Salvar</Button>
                      <Button variant="secondary" className="px-2 py-1 text-xs" onClick={() => { setEditingPunchId(null); setEditPunchTime("") }}>
                        Cancelar
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-neutral-600">{formatDateTime(p.time)}</span>
                      <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => startEditPunch(p)}>Editar horário</Button>
                      <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => removePunch(p.id)}>Remover</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-end gap-2 border-t border-neutral-100 pt-4">
            <Select label="Tipo de marcação" value={effectiveAddType} onChange={(e) => setAddType(e.target.value)} className="w-52">
              {tiposDisponiveis.map((t) => <option key={t} value={t}>{t}</option>)}
            </Select>
            <TextField label="Horário" type="time" value={addTime} onChange={(e) => setAddTime(e.target.value)} className="w-28" />
            <Button onClick={addPunch}>Adicionar marcação</Button>
          </div>
        </Card>
      )}

      {cpf && (
        <Card>
          <h3 className="mb-1 text-base font-semibold text-neutral-900">Lançar falta, carga reduzida, hora extra ou home office</h3>
          <p className="mb-4 text-xs text-neutral-500">
            Não é usado pra corrigir marcação — isso é feito na lista acima. Falta abonada conta o dia inteiro
            como se tivesse trabalhado (ex.: atestado, férias). Falta não justificada faz o oposto — desconta
            o dia inteiro do saldo, já que não há amparo legal pra abonar. Carga reduzida é pra quando o funcionário
            trabalha de verdade, só que uma fração do dia — ex.: estagiário com prova na faculdade, que
            comparece só metade da jornada; a meta daquele dia cai proporcionalmente, e a tolerância normal
            de 10min continua valendo em cima da meta reduzida. Home office marca o dia como trabalho remoto
            (fica registrado no espelho e na planilha) e libera o limitador de localização só nesse dia, mesmo
            pra quem não é home office permanente. Hora extra não depende da carga horária: informe a
            quantidade (HH:MM) pra somar essas horas como positivas no dia — mesmo sem marcação batida —
            ou deixe a quantidade em branco pra que tudo o que foi batido no dia conte como hora extra
            (ex.: feriado trabalhado). Sábado e domingo já contam automaticamente como hora extra, sem
            precisar lançar nada.
          </p>
          {isWeekend(date) && (
            <p className="mb-4 rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
              {date} é fim de semana: as marcações desse dia já entram inteiras como horas positivas (basta
              Entrada e Saída; intervalo é opcional). Só lance hora extra aqui se quiser somar horas que não
              foram batidas no ponto.
            </p>
          )}
          <form className="grid grid-cols-1 gap-4 sm:grid-cols-2" onSubmit={handleSubmitFalta}>
            <Select label="Tipo de lançamento" value={lancamentoTipo} onChange={(e) => setLancamentoTipo(e.target.value)}>
              <option value="falta">Falta</option>
              <option value="carga_reduzida">Carga reduzida</option>
              <option value={HORA_EXTRA_KIND}>Hora extra</option>
              <option value="home_office">Home office</option>
            </Select>

            {lancamentoTipo === "falta" && (
              <Select label="Categoria" value={motivoFalta} onChange={(e) => setMotivoFalta(e.target.value)}>
                {FALTA_MOTIVOS.map((m) => <option key={m} value={m}>{m}</option>)}
              </Select>
            )}
            {lancamentoTipo === "carga_reduzida" && (
              <TextField
                label="Percentual da jornada exigido nesse dia (opcional)" type="number" min="1" max="99" step="5"
                placeholder="Em branco = 50% (padrão pra prova)"
                value={percentualCarga} onChange={(e) => setPercentualCarga(e.target.value)}
              />
            )}

            {lancamentoTipo === HORA_EXTRA_KIND && (
              <TextField
                label="Quantidade de hora extra (HH:MM, opcional)"
                placeholder="ex.: 02:30 — em branco = o dia inteiro batido conta como extra"
                value={horaExtraQtd} onChange={(e) => setHoraExtraQtd(e.target.value)}
              />
            )}

            <TextField
              label={
                lancamentoTipo === "home_office" || (lancamentoTipo === "falta" && motivoFalta === FALTA_NAO_JUSTIFICADA)
                  ? "Motivo / observação (opcional)" : "Motivo / observação"
              }
              className="sm:col-span-2"
              placeholder={lancamentoTipo === "carga_reduzida" ? "ex.: Prova na faculdade" : lancamentoTipo === HORA_EXTRA_KIND ? "ex.: Plantão de sábado / feriado trabalhado / audiência fora do horário" : lancamentoTipo === "home_office" ? "ex.: Trabalho remoto autorizado" : ""}
              value={motivo} onChange={(e) => setMotivo(e.target.value)}
            />
            <div className="sm:col-span-2">
              <Button type="submit">
                {lancamentoTipo === "falta"
                  ? (motivoFalta === FALTA_NAO_JUSTIFICADA ? "Salvar falta não justificada" : "Salvar falta abonada")
                  : lancamentoTipo === "carga_reduzida" ? "Salvar carga reduzida"
                  : lancamentoTipo === HORA_EXTRA_KIND ? "Salvar hora extra" : "Salvar home office"}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {cpf && existing.length > 0 && (
        <Card>
          <h3 className="mb-4 text-base font-semibold text-neutral-900">Anotações do dia {date}</h3>
          <ul className="divide-y divide-neutral-100">
            {existing.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <div>
                  <p className="text-neutral-900">
                    {t.kind === "falta" && `Falta: ${t.motivo_categoria}`}
                    {t.kind === "carga_reduzida" && `Carga reduzida: ${t.percentual_carga || 50}% da jornada`}
                    {t.kind === HORA_EXTRA_KIND && (t.minutos_extra
                      ? `Hora extra: +${minutesToHHMM(t.minutos_extra)}`
                      : "Hora extra: dia inteiro sem meta (tudo o que foi batido conta como positivo)")}
                    {t.kind === "home_office" && "Home office"}
                    {t.kind === "inclusao" && `Inclusão (legado): ${t.tipo_marcacao} às ${formatDateTime(t.horario)}`}
                  </p>
                  {t.motivo && <p className="text-xs text-neutral-500">{t.motivo}</p>}
                </div>
                <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => removeEntry(t.id)}>Remover</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}
