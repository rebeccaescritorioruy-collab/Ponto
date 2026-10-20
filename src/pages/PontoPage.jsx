import { useCallback, useEffect, useState } from "react"
import { supabase } from "../lib/supabase"
import { useSession } from "../hooks/useSession"
import { useEmployers } from "../hooks/useEmployers"
import { todayKey, sha256, proximoTipoMarcacao, empresaDoVinculo } from "../lib/calculo"
import { buildComprovanteText, downloadComprovanteTexto, downloadComprovanteXLSX } from "../lib/export"
import { collectPunchOrigin, distanceMeters } from "../lib/geo"
import EmployeeLoginForm from "../components/ponto/EmployeeLoginForm"
import ClockPunchCard from "../components/ponto/ClockPunchCard"
import ComprovanteCard from "../components/ponto/ComprovanteCard"
import ChangePasswordForm from "../components/ponto/ChangePasswordForm"
import Alert from "../components/ui/Alert"

export default function PontoPage() {
  const {
    activeEmployees, employeesLoading, loggedInEmployee, employeeError, setEmployeeError,
    loginEmployee, changeOwnPassword,
  } = useSession()
  const { employers } = useEmployers()

  const [loginCpf, setLoginCpf] = useState("")
  const [loginPassword, setLoginPassword] = useState("")
  const [punchesState, setPunchesState] = useState({ cpf: null, items: [] })
  const [treatmentsHojeState, setTreatmentsHojeState] = useState({ cpf: null, items: [] })
  const [lastReceipt, setLastReceipt] = useState(null)
  const [comprovanteStatus, setComprovanteStatus] = useState(null)
  const [stamping, setStamping] = useState(false)
  const [showChangePassword, setShowChangePassword] = useState(false)
  const [notice, setNotice] = useState(null)

  const punches = loggedInEmployee && punchesState.cpf === loggedInEmployee.cpf ? punchesState.items : []
  const treatmentsHoje = loggedInEmployee && treatmentsHojeState.cpf === loggedInEmployee.cpf ? treatmentsHojeState.items : []

  const loadPunches = useCallback((cpf) => {
    if (!cpf) return
    supabase
      .from("punches").select("*").eq("cpf", cpf)
      .gte("time", `${todayKey()}T00:00:00`)
      .lte("time", `${todayKey()}T23:59:59`)
      .order("time", { ascending: true })
      .then(({ data, error }) => {
        if (!error) setPunchesState({ cpf, items: data || [] })
      })
  }, [])

  // Busca um eventual tratamento de carga reduzida lançado pelo admin pra hoje — sem isso,
  // o botão de bater ponto não saberia que hoje o funcionário não tem intervalo previsto, e
  // rotularia a 2ª marcação do dia como "Início do intervalo" por engano.
  const loadTreatmentsHoje = useCallback((cpf) => {
    if (!cpf) return
    supabase
      .from("treatments").select("*").eq("cpf", cpf).eq("date", todayKey())
      .then(({ data, error }) => {
        if (!error) {
          setTreatmentsHojeState({
            cpf,
            items: (data || []).map((row) => ({ kind: row.kind, percentualCarga: row.percentual_carga })),
          })
        }
      })
  }, [])

  // Busca as marcações/tratamentos de hoje sempre que o funcionário logado muda — efeito de
  // sincronização com o Supabase (fonte externa), não um espelhamento de estado local.
  useEffect(() => {
    loadPunches(loggedInEmployee?.cpf)
    loadTreatmentsHoje(loggedInEmployee?.cpf)
  }, [loggedInEmployee, loadPunches, loadTreatmentsHoje])

  // Zera o comprovante/senha/troca-de-senha quando o funcionário logado muda. Ajuste de
  // estado durante a renderização (guardado por comparação), em vez de efeito, seguindo o
  // padrão recomendado para "resetar estado quando uma dependência muda".
  const [syncedEmployeeCpf, setSyncedEmployeeCpf] = useState(loggedInEmployee?.cpf ?? null)
  if ((loggedInEmployee?.cpf ?? null) !== syncedEmployeeCpf) {
    setSyncedEmployeeCpf(loggedInEmployee?.cpf ?? null)
    setLastReceipt(null)
    setComprovanteStatus(null)
    if (!loggedInEmployee) {
      setLoginPassword("")
      setShowChangePassword(false)
    }
  }

  const empresa = loggedInEmployee ? empresaDoVinculo(employers, loggedInEmployee.vinculo) : null

  async function handleLogin() {
    const ok = await loginEmployee(loginCpf, loginPassword)
    if (ok) setLoginPassword("")
  }

  async function handlePunch() {
    if (!loggedInEmployee || stamping) return
    setStamping(true)
    setEmployeeError(null)
    try {
      // Coleta IP/localização primeiro — a localização é sempre obrigatória pra bater o
      // ponto (independente de bloqueio por endereço específico estar configurado ou não),
      // então precisa confirmar antes de decidir se registra.
      const { ip, latitude, longitude, accuracyM, altitude, altitudeAccuracyM, locationError } = await collectPunchOrigin()

      if (latitude === null || longitude === null) {
        setEmployeeError(
          "É necessário autorizar o acesso à localização do navegador para bater o ponto. "
          + "Permita o acesso (ícone de localização na barra de endereço) e tente de novo."
        )
        setStamping(false)
        return
      }

      // O limitador de localização é por cidade (sede), não por vínculo — um CLT e um
      // estagiário na mesma cidade caem no mesmo limite. Home office é a exceção: aquele
      // funcionário específico (ou, pontualmente, um dia marcado como home office em Faltas
      // e ajustes) pode bater o ponto de qualquer lugar — IP/localização continuam sendo
      // registrados normalmente, só não há checagem de raio.
      // A sede é lida do banco na hora da batida, não da lista carregada quando a página abriu:
      // senão quem estava com a tela aberta antes de o admin ligar o bloqueio passava sem
      // checagem nenhuma. Se não der pra conferir, não registra. O banco repete essa mesma
      // checagem (trigger punches_bloqueio_localizacao) como garantia final.
      const homeOfficeHoje = loggedInEmployee.homeOffice || treatmentsHoje.some((t) => t.kind === "home_office")
      const { data: sede, error: sedeError } = await supabase
        .from("sedes").select("*").eq("cidade", loggedInEmployee.cidade).maybeSingle()
      if (sedeError) {
        setEmployeeError("Não foi possível verificar o local permitido pra bater o ponto. Tente novamente.")
        setStamping(false)
        return
      }
      const exigeLocalizacaoEspecifica = !homeOfficeHoje && sede?.bloqueio_localizacao_ativo
      if (exigeLocalizacaoEspecifica && (sede.latitude === null || sede.longitude === null)) {
        setEmployeeError("O bloqueio por localização está ativo, mas a sede ainda não tem o local configurado. Avise o administrador.")
        setStamping(false)
        return
      }
      if (exigeLocalizacaoEspecifica) {
        const dist = distanceMeters(latitude, longitude, sede.latitude, sede.longitude)
        const raio = sede.raio_metros || 150
        if (dist > raio) {
          setEmployeeError(
            `Você está a ${Math.round(dist)}m do local exigido pra bater o ponto (máximo permitido: ${raio}m). `
            + "Ponto não registrado."
          )
          setStamping(false)
          return
        }
      }

      const { data: counter } = await supabase.from("nsr_counter").select("*").single()
      const nextNsr = (counter?.valor || 0) + 1
      const nextType = proximoTipoMarcacao(loggedInEmployee, treatmentsHoje, punches.length)
      const time = new Date().toISOString()
      const hash = await sha256(`${nextNsr}|${loggedInEmployee.cpf}|${nextType}|${time}`)
      const { data: inserted, error: insertError } = await supabase
        .from("punches")
        .insert({
          cpf: loggedInEmployee.cpf, nsr: nextNsr, type: nextType, time, hash,
          ip, latitude, longitude, accuracy_m: accuracyM, location_error: locationError,
          altitude, altitude_accuracy_m: altitudeAccuracyM,
        })
        .select()
        .single()
      if (insertError) throw insertError
      // upsert (não update) para recriar a linha caso o contador tenha sido apagado num reset geral
      await supabase.from("nsr_counter").upsert({ id: 1, valor: nextNsr })
      setPunchesState({ cpf: loggedInEmployee.cpf, items: [...punches, inserted] })
      setLastReceipt(inserted)
      setComprovanteStatus(null)
    } catch (err) {
      // P0001 = recusa levantada pelo próprio banco (ex.: fora do raio da sede) — a mensagem
      // dele já explica o motivo pro funcionário.
      setEmployeeError(err?.code === "P0001" ? err.message : "Não foi possível registrar o ponto. Tente novamente.")
    }
    setTimeout(() => setStamping(false), 450)
  }

  async function handleChangePassword(newPassword, newPasswordConfirm) {
    if (newPassword.length < 4) return setEmployeeError("A senha deve ter ao menos 4 caracteres.")
    if (newPassword !== newPasswordConfirm) return setEmployeeError("As senhas não coincidem.")
    const ok = await changeOwnPassword(newPassword)
    if (ok) {
      setShowChangePassword(false)
      setNotice("Senha alterada.")
      setTimeout(() => setNotice(null), 2500)
    }
  }

  async function handleCopyComprovante() {
    if (!lastReceipt || !loggedInEmployee) return
    const texto = buildComprovanteText(lastReceipt, loggedInEmployee, empresa)
    try {
      await navigator.clipboard.writeText(texto)
      setComprovanteStatus("Texto do comprovante copiado. Cole num e-mail ou mensagem para enviar.")
    } catch {
      setComprovanteStatus("Não foi possível copiar automaticamente. Selecione o texto do comprovante manualmente.")
    }
  }

  function handleDownloadComprovante() {
    if (!lastReceipt || !loggedInEmployee) return
    const filename = downloadComprovanteTexto(lastReceipt, loggedInEmployee, empresa)
    setComprovanteStatus(`Baixando ${filename}. Se o download não começou sozinho, use "Copiar texto" e cole num arquivo.`)
  }

  function handleDownloadComprovanteXLSX() {
    if (!lastReceipt || !loggedInEmployee) return
    const filename = downloadComprovanteXLSX(lastReceipt, loggedInEmployee, empresa)
    setComprovanteStatus(`Baixando ${filename}.`)
  }

  if (!loggedInEmployee) {
    return (
      <div className="mx-auto max-w-md space-y-4">
        {employeeError && <Alert tone="error">{employeeError}</Alert>}
        <EmployeeLoginForm
          employees={activeEmployees}
          loading={employeesLoading}
          cpf={loginCpf}
          setCpf={setLoginCpf}
          password={loginPassword}
          setPassword={setLoginPassword}
          onSubmit={handleLogin}
        />
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      {employeeError && <Alert tone="error">{employeeError}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <ClockPunchCard
        employee={loggedInEmployee}
        punches={punches}
        treatmentsHoje={treatmentsHoje}
        onPunch={handlePunch}
        stamping={stamping}
        onToggleChangePassword={() => setShowChangePassword((v) => !v)}
      />
      {lastReceipt && (
        <ComprovanteCard
          receipt={lastReceipt}
          status={comprovanteStatus}
          onCopy={handleCopyComprovante}
          onDownload={handleDownloadComprovante}
          onDownloadXLSX={handleDownloadComprovanteXLSX}
        />
      )}
      {showChangePassword && (
        <ChangePasswordForm onSubmit={handleChangePassword} onCancel={() => setShowChangePassword(false)} />
      )}
    </div>
  )
}
