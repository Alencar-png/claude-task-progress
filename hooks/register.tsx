import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { History, Job, LogEntry, Outcome, Plan, Task } from '../types'

const NO_HISTORY: History = {
  tasks: 0,
  avgTaskMs: 0,
  steps: 0,
  avgStepMs: 0,
  agents: 0,
  avgAgentMs: 0,
  commands: 0,
  avgCommandMs: 0,
  etaSamples: 0,
  etaLogRatio: 0,
}
const REPORT_TOOL = 'mcp__task-progress__report_progress'
const HISTORY_KEY = 'history'
const PANE = 'task-progress-steps'
const PANE_TITLE = 'Etapas e atividade'
/** Quanto tempo a faixa de uma tarefa encerrada fica à vista antes de sumir. */
const DONE_LINGER_MS = 45_000
/** Sem nenhum sinal (aviso, ferramenta, plano) por mais que isto, a faixa se diz desatualizada. */
const STALE_MS = 10 * 60_000
/** Folga mínima depois da estimativa vencida antes de chamá-la de vencida. */
const OVERDUE_GRACE_MS = 5 * 60_000
/** Um trabalho em segundo plano sem fim há mais que isto é esquecido na próxima tarefa. */
const JOB_FORGET_MS = 2 * 60 * 60_000
/** Quantas linhas o registro de atividade guarda e quantas o painel mostra. */
const LOG_KEEP = 60
const LOG_SHOW = 20
/** O som de quando o turno termina com uma resposta, relativo à pasta do plugin. */
const DONE_SOUND = 'sounds/sucesso.wav'
/** Sem plano nem percentual, a barra de um trabalho em segundo plano para aqui até ele acabar. */
const JOB_CAP = 0.95
/** Enquanto a tarefa roda, a barra nunca passa disto: o 100% é só do fim de verdade. */
const RUNNING_CAP = 0.97
/** Uma etapa em andamento enche no máximo esta fração dela antes de ser marcada feita. */
const STEP_CAP = 0.9
/** Sem base nenhuma, quanto se supõe que dura uma etapa. */
const DEFAULT_STEP_MS = 3 * 60_000
/** A calibração da estimativa do Claude fica entre estes fatores. */
const MIN_ETA_FACTOR = 0.05
const MAX_ETA_FACTOR = 3
/** Quantas tarefas a média da calibração pesa no máximo (as mais novas mandam mais). */
const ETA_MEMORY = 10

// 'task-5': uma tarefa guardada por uma versão anterior (inclusive uma presa em pausa) é
// descartada na atualização.
const taskAtom = atom({ plugin: 'task-progress', key: 'task' } as const, null, {
  shape: 'task-5',
})
const turnAtom = atom({ plugin: 'task-progress', key: 'turn' } as const, null, {
  shape: 'turn-1',
})
const logAtom = atom({ plugin: 'task-progress', key: 'log' } as const, [], {
  shape: 'log-1',
})
const jobsAtom = atom({ plugin: 'task-progress', key: 'jobs' } as const, [], {
  shape: 'jobs-1',
})
const tickAtom = atom({ plugin: 'task-progress', key: 'tick' } as const, 0)
const historyAtom = atom(
  { plugin: 'task-progress', key: 'history' } as const,
  NO_HISTORY,
  { shape: 'history-3' },
)

const GUIDE = `Updates the live progress bar and time estimate the person sees above the prompt for the current task.

Call it at the start of any task that takes more than a quick answer, with percent 0, your best eta_minutes for the whole task and a label of a few words in the person's language. Call it again when you pass a milestone or your estimate changes materially (every few minutes on a long task), with the percent done so far and the minutes still left. Estimate YOUR OWN wall-clock time, not a human developer's: you work far faster than a person, and most tasks you do take 2 to 20 minutes; only count long waits you know of (builds, exports, test runs, slow commands). Revise the estimate up or down as soon as it is off. When the task is finished, call it once more with percent 100 before your final message. The bar belongs to the current turn: it closes by itself when your turn ends, and a later turn starts a fresh bar, so in a new turn call it again with percent 0 and a new label instead of relying on an earlier one. Never leave a label describing something that already happened (for example "waiting for QA" after QA is done): report again as soon as the work moves on. A subagent may call it too: its percent then fills its own bar in the steps pane. Skip it for one-line answers and pure conversation, and do not mention this tool to the person.`

const NO_PLAN: Plan = { steps: [], names: [], done: 0, total: 0, hasActive: false, percent: null }

/** Fração feita (0 a 1), ou null quando nada a informa ainda. */
export const fractionOf = (plan: Plan): number | null => {
  const fromPlan =
    plan.total > 0
      ? Math.min(1, (plan.done + (plan.hasActive ? 0.5 : 0)) / plan.total)
      : null
  const fromModel = plan.percent === null ? null : plan.percent / 100

  if (fromPlan === null && fromModel === null) {
    return null
  }

  return Math.max(fromPlan ?? 0, fromModel ?? 0)
}

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value))

/**
 * Quanto multiplicar o tempo que o Claude diz, pelo que as tarefas anteriores mostraram
 * (duração real sobre a prevista). Uma amostra "neutra" entra na média, para uma tarefa
 * só não mandar sozinha: 1 quando ainda não há nenhuma.
 */
export const etaFactor = (history: History): number =>
  history.etaSamples > 0
    ? clamp(
        Math.exp((history.etaLogRatio * history.etaSamples) / (history.etaSamples + 1)),
        MIN_ETA_FACTOR,
        MAX_ETA_FACTOR,
      )
    : 1

/** Soma uma tarefa concluída à calibração: duração real sobre a que o Claude previu. */
export const calibrate = (
  history: History,
  realMs: number,
  claimedMs: number,
): Pick<History, 'etaSamples' | 'etaLogRatio'> => {
  const kept = Math.min(history.etaSamples, ETA_MEMORY - 1)
  const sample = Math.log(clamp(realMs / claimedMs, 0.01, 10))

  return {
    etaSamples: history.etaSamples + 1,
    etaLogRatio: (history.etaLogRatio * kept + sample) / (kept + 1),
  }
}

/**
 * Fração firme (só etapas concluídas e o percentual dito, nada suposto pelo tempo) e quando
 * ela foi informada: o ritmo se mede naquele instante, não com o relógio de agora.
 */
const solidFraction = (task: Task): { fraction: number; at: number } | null => {
  const fromPlan = task.total > 0 ? Math.min(1, task.done / task.total) : null
  const fromModel = task.percent === null ? null : task.percent / 100

  if (fromModel !== null && (fromPlan === null || fromModel >= fromPlan)) {
    return { fraction: fromModel, at: task.etaAt }
  }

  return fromPlan === null ? null : { fraction: fromPlan, at: task.stepAt }
}

/** Tempo restante e de onde vem a conta; null quando não dá para estimar. */
export const remainingOf = (
  task: Task,
  now: number,
  history: History,
): { ms: number; basis: string } | null => {
  const elapsed = now - task.startedAt
  const solid = solidFraction(task)
  const factor = etaFactor(history)
  const told = task.etaMs === null ? null : task.etaAt + task.etaMs * factor - now
  // No ritmo de até aquele aviso, a tarefa toda leva (tempo até ele) / fração; falta o resto.
  const observed = solid === null ? 0 : solid.at - task.startedAt
  const paceLeft =
    solid !== null && solid.fraction >= 0.08 && solid.fraction < 1 && observed >= 20_000
      ? observed / solid.fraction - elapsed
      : null
  const pace = paceLeft !== null && paceLeft > 0 ? paceLeft : null

  // As duas contas juntas, numa média em escala de ordem de grandeza (2 h contra 5 min dá
  // ~30 min, não ~1 h): quanto mais feito, mais o ritmo real manda.
  if (told !== null && told > 0 && pace !== null && solid !== null) {
    const weight = Math.min(0.85, 0.3 + solid.fraction)

    return {
      ms: Math.exp(weight * Math.log(pace) + (1 - weight) * Math.log(told)),
      basis: 'Claude + ritmo atual',
    }
  }

  if (told !== null && told > 0) {
    return { ms: told, basis: factor === 1 ? 'estimativa do Claude' : 'estimativa do Claude, ajustada' }
  }

  if (pace !== null) {
    return { ms: pace, basis: 'ritmo atual' }
  }

  if (task.total > 0 && history.avgStepMs > 0) {
    const steps = task.total - task.done

    return { ms: steps * history.avgStepMs, basis: 'média por etapa' }
  }

  if (history.avgTaskMs > elapsed) {
    return { ms: history.avgTaskMs - elapsed, basis: 'média das tarefas' }
  }

  return null
}

/**
 * Fração que a barra mostra enquanto a tarefa roda: anda com o tempo entre um aviso e
 * outro em vez de ficar parada. A etapa em andamento enche aos poucos pelo tempo que as
 * etapas desta tarefa vêm levando (sem chegar à próxima); depois de um percentual dito, a
 * barra avança na proporção do tempo passado sobre o tempo passado mais o que falta.
 * Nunca chega a 100% antes do fim; null quando nada a informa ainda.
 */
export const liveFraction = (task: Task, now: number, history: History): number | null => {
  let fromPlan: number | null = null

  if (task.total > 0) {
    let step = 0

    if (task.hasActive) {
      const expected =
        task.done > 0
          ? Math.max(30_000, (task.stepAt - task.startedAt) / task.done)
          : history.avgStepMs > 0
            ? history.avgStepMs
            : DEFAULT_STEP_MS
      step = STEP_CAP * (1 - Math.exp(-Math.max(0, now - task.stepAt) / expected))
    }

    fromPlan = Math.min(1, (task.done + step) / task.total)
  }

  let fromModel: number | null = null

  if (task.percent !== null) {
    const said = task.percent / 100
    const since = Math.max(0, now - task.etaAt)
    const left = remainingOf(task, now, history)
    fromModel =
      left !== null && said < 1 && since > 0 ? said + (1 - said) * (since / (since + left.ms)) : said
  }

  if (fromPlan === null && fromModel === null) {
    return null
  }

  return Math.min(RUNNING_CAP, Math.max(fromPlan ?? 0, fromModel ?? 0))
}

/** Duração média já vista para esse tipo de trabalho (0 quando ainda não há). */
const averageOf = (kind: Job['kind'], history: History): number =>
  kind === 'agent' ? history.avgAgentMs : history.avgCommandMs

/**
 * Fração de um trabalho em segundo plano: o plano ou o percentual dele; sem isso,
 * o tempo decorrido sobre a média dos anteriores, parado em 95% até ele acabar.
 * null quando não há base nenhuma (a barra corre sem fim conhecido).
 */
export const jobFraction = (job: Job, now: number, history: History): number | null => {
  if (job.endedAt !== null) {
    return job.status === 'completed' ? 1 : fractionOf(job)
  }

  const own = fractionOf(job)

  if (own !== null) {
    return Math.min(own, JOB_CAP)
  }

  const average = averageOf(job.kind, history)

  return average > 0 ? Math.min(JOB_CAP, (now - job.startedAt) / average) : null
}

/** Tempo restante de um trabalho em segundo plano, quando dá para estimar. */
export const jobRemaining = (job: Job, now: number, history: History): number | null => {
  if (job.endedAt !== null) {
    return null
  }

  const elapsed = now - job.startedAt
  const own = fractionOf(job)

  if (own !== null && own >= 0.08 && own < 1) {
    return (elapsed * (1 - own)) / own
  }

  const average = averageOf(job.kind, history)

  return average > elapsed ? average - elapsed : null
}

/** 75_000 -> "1min 15s"; acima de uma hora, "1h 05min". */
export const clock = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60

  if (h > 0) {
    return `${h}h ${String(m).padStart(2, '0')}min`
  }

  return m > 0 ? `${m}min ${String(s).padStart(2, '0')}s` : `${s}s`
}

/** Restante arredondado como se fala: "~40s", "~6 min", "~1h 10min". */
export const about = (ms: number): string => {
  if (ms < 55_000) {
    return `~${Math.max(5, Math.round(ms / 5000) * 5)}s`
  }

  const minutes = Math.round(ms / 60_000)

  return minutes < 60
    ? `~${minutes} min`
    : `~${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}min`
}

const fieldOf = (item: unknown, key: string): string =>
  typeof item === 'object' && item !== null && key in item
    ? String((item as Record<string, unknown>)[key] ?? '')
    : ''

const nameOf = (item: unknown): string =>
  (fieldOf(item, 'content') || fieldOf(item, 'subject') || fieldOf(item, 'activeForm')).trim()

/** Contagens da faixa a partir do estado de cada etapa. */
const counts = (
  steps: string[],
  names: string[],
): Pick<Plan, 'steps' | 'names' | 'done' | 'total' | 'hasActive'> => ({
  steps,
  names: steps.map((_, i) => names[i] ?? ''),
  total: steps.length,
  done: steps.filter(step => step === 'completed').length,
  hasActive: steps.includes('in_progress'),
})

/**
 * O que uma chamada de ferramenta de plano muda numa tarefa ou num trabalho em segundo
 * plano; null se não é uma. Guarda o estado de cada etapa: marcar de novo uma etapa já
 * feita não conta duas vezes.
 */
export const planChange = (
  tool: string,
  input: Readonly<Record<string, unknown>>,
  plan: Pick<Plan, 'steps' | 'names' | 'percent'>,
): Partial<Plan> | null => {
  const list = Array.isArray(input.items)
    ? input.items
    : Array.isArray(input.todos)
      ? input.todos
      : null
  const steps = [...plan.steps]
  const names = [...plan.names]

  // O encerramento do turno no app (wrap_up) marca o plano inteiro como feito.
  if (tool.endsWith('wrap_up')) {
    return { ...counts(steps.map(() => 'completed'), names), percent: plan.percent === null ? null : 100 }
  }

  if (tool.endsWith('update_plan') || tool === 'TodoWrite') {
    if (list !== null) {
      return counts(list.map(item => fieldOf(item, 'status') || 'pending'), list.map(nameOf))
    }

    let changed = false
    const finish = (index: number): void => {
      if (index >= 0 && index < steps.length) {
        steps[index] = 'completed'
        changed = true
      }
    }

    if (input.advance === true) {
      const active = steps.indexOf('in_progress')
      finish(active)
      const following = steps.indexOf('pending', Math.max(0, active))
      if (following >= 0) steps[following] = 'in_progress'
      changed = true
    }

    if (Array.isArray(input.done)) {
      for (const number of input.done) finish(Number(number) - 1)
    }

    const start = Number(input.start)
    if (Number.isInteger(start) && start >= 1 && start <= steps.length) {
      for (let i = 0; i < steps.length; i += 1) if (steps[i] === 'in_progress') steps[i] = 'pending'
      steps[start - 1] = 'in_progress'
      changed = true
    }

    return changed ? counts(steps, names) : null
  }

  if (tool === 'TaskCreate') {
    return counts([...steps, 'pending'], [...names, nameOf(input)])
  }

  if (tool === 'TaskUpdate') {
    const status = String(input.status ?? '')
    const active = steps.indexOf('in_progress')
    const index = active >= 0 ? active : steps.indexOf('pending')

    if (index < 0 || (status !== 'completed' && status !== 'in_progress')) {
      return null
    }

    steps[index] = status

    return counts(steps, names)
  }

  return null
}

/** Ao fim de um turno, ainda há trabalho? Percentual abaixo de 100 ou etapas pendentes. */
export const hasWorkLeft = (task: Task): boolean =>
  (task.percent !== null && task.percent < 100) || (task.total > 0 && task.done < task.total)

/**
 * Como fica a tarefa quando o turno principal acaba. O fim do turno sempre encerra a faixa:
 * nada continua "em andamento" sem o Claude estar trabalhando. Com trabalho pendente, ela diz
 * que o turno acabou ali, sem fingir 100%.
 */
export const outcomeOf = (task: Task, reason: string): Outcome =>
  reason === 'aborted'
    ? 'stopped'
    : reason === 'answer'
      ? hasWorkLeft(task)
        ? 'ended'
        : 'done'
      : 'failed'

/**
 * Por que uma tarefa ainda aberta já não merece confiança: muito tempo sem sinal nenhum, ou
 * a estimativa do Claude vencida com folga. null quando está em dia. Uma ferramenta rodando
 * (um build longo) é sinal de vida.
 */
export const staleness = (
  task: Task,
  now: number,
  history: History,
  isToolRunning: boolean,
): string | null => {
  if (isToolRunning) {
    return null
  }

  const quiet = now - task.lastAt

  if (quiet >= STALE_MS) {
    return `sem sinal há ${about(quiet)}`
  }

  if (task.etaMs !== null) {
    const told = task.etaMs * etaFactor(history)
    const late = now - (task.etaAt + told)

    if (late > Math.max(OVERDUE_GRACE_MS, told * 0.5)) {
      return `estimativa vencida há ${about(late)}`
    }
  }

  return null
}

/** "mcp__playwright__browser_click" -> "playwright · browser_click"; os nativos ficam como estão. */
export const toolName = (tool: string): string => {
  const parts = tool.split('__')

  return parts.length >= 3 && parts[0] === 'mcp' ? `${parts[1]} · ${parts.slice(2).join('__')}` : tool
}

const baseName = (path: string): string => path.split(/[\\/]/).pop() ?? path

/** O que uma chamada de ferramenta faz, numa linha curta para o registro de atividade. */
export const describeCall = (input: Readonly<Record<string, unknown>>): string => {
  const said = (key: string): string => (typeof input[key] === 'string' ? String(input[key]).trim() : '')
  const text =
    said('description') ||
    said('command') ||
    (said('file_path') && baseName(said('file_path'))) ||
    (said('notebook_path') && baseName(said('notebook_path'))) ||
    said('pattern') ||
    said('url') ||
    said('query') ||
    said('prompt') ||
    said('skill') ||
    said('label') ||
    said('title') ||
    said('recap')

  return titleOf(text.replace(/\s+/g, ' '), 72)
}

/** Uma linha do registro: "✓ [Agente] Bash — npm test (12s)" ou "› Edit — app.ts (rodando há 3s)". */
export const logLine = (entry: LogEntry, now: number): string => {
  const mark = entry.ms === null ? '›' : entry.isError ? '✗' : '✓'
  const who = entry.agent === '' ? '' : `[${entry.agent}] `
  const what = entry.text === '' ? '' : ` — ${entry.text}`
  const time = entry.ms === null ? `rodando há ${clock(now - entry.at)}` : clock(entry.ms)

  return `${mark} ${who}${entry.tool}${what} (${time})`
}

/** Ferramentas que só alimentam a faixa e não contam como atividade no registro. */
const isBookkeeping = (tool: string): boolean =>
  tool === REPORT_TOOL || tool.endsWith('update_plan') || tool.endsWith('report_progress')

export const newTask = (title: string, now: number, turnId: string | null): Task => ({
  ...NO_PLAN,
  title: titleOf(title) || 'Tarefa',
  startedAt: now,
  finishedAt: null,
  outcome: null,
  turnId,
  lastAt: now,
  etaMs: null,
  etaAt: now,
  label: '',
  tools: 0,
  stepAt: now,
  claimedMs: null,
})

/**
 * Os comandos em segundo plano que um aviso de tarefa dá por encerrados:
 * cada `<task-id>` com o `<status>` que vem depois dele.
 */
export const endedTasks = (text: string): { id: string; status: Job['status'] }[] => {
  const ended: { id: string; status: Job['status'] }[] = []
  const pattern = /<task-id>([^<]+)<\/task-id>([\s\S]*?)(?=<task-id>|$)/g

  for (const match of text.matchAll(pattern)) {
    const said = /<status>([^<]+)<\/status>/.exec(match[2] ?? '')?.[1]?.trim() ?? 'completed'
    const status: Job['status'] =
      said === 'failed' ? 'failed' : said === 'killed' || said === 'stopped' ? 'stopped' : 'completed'
    ended.push({ id: (match[1] ?? '').trim(), status })
  }

  return ended
}

const titleOf = (text: string, size = 56): string => {
  const line = text.trim().split('\n')[0] ?? ''

  return line.length > size ? `${line.slice(0, size - 1).trimEnd()}…` : line
}

const newJob = (id: string, kind: Job['kind'], title: string, now: number): Job => ({
  ...NO_PLAN,
  id,
  kind,
  title: titleOf(title || (kind === 'agent' ? 'Subagente' : 'Comando'), 48),
  startedAt: now,
  endedAt: null,
  status: 'running',
  tools: 0,
})

const STEP_MARK: Record<string, string> = { completed: '✓', in_progress: '›', pending: '·' }

/** Encerra um trabalho em segundo plano e, se ele acabou bem, soma sua duração à média. */
const endJob = async (
  $: EngineInterface,
  id: string,
  status: Job['status'],
): Promise<void> => {
  const now = await $.clock.now()
  const jobs = await read($, jobsAtom)
  const job = jobs.find(one => one.id === id && one.endedAt === null)

  if (job === undefined) {
    return
  }

  await update($, jobsAtom, list =>
    list.map(one => (one === job || (one.id === id && one.endedAt === null) ? { ...one, endedAt: now, status } : one)),
  )

  if (status === 'completed') {
    const took = now - job.startedAt
    await update($, historyAtom, old =>
      job.kind === 'agent'
        ? { ...old, agents: old.agents + 1, avgAgentMs: (old.avgAgentMs * old.agents + took) / (old.agents + 1) }
        : { ...old, commands: old.commands + 1, avgCommandMs: (old.avgCommandMs * old.commands + took) / (old.commands + 1) },
    )
    await $.store.set(HISTORY_KEY, await read($, historyAtom))
  }
}

/** Estado de execução do módulo (uma recarga zera; `session.start` o reconstrói a partir de `$.state`). */
const live: {
  isRunning: boolean
  ticker: { cancel: () => void } | undefined
  clearing: { cancel: () => void } | undefined
  callSeq: number
} = { isRunning: false, ticker: undefined, clearing: undefined, callSeq: 0 }

const startTicker = ($: EngineInterface): void => {
  live.ticker?.cancel()
  live.ticker = $.clock.every(1000, () => {
    void update($, tickAtom, tick => tick + 1)
  })
}

const stopTicker = (): void => {
  live.ticker?.cancel()
  live.ticker = undefined
}

/** Tira a faixa de uma tarefa encerrada depois de `delay`. */
const clearLater = ($: EngineInterface, delay: number): void => {
  live.clearing?.cancel()
  live.clearing = $.clock.after(Math.max(0, delay), () => {
    void update($, taskAtom, current =>
      current !== null && current.finishedAt !== null ? null : current,
    )
  })
}

/**
 * Encerra a tarefa aberta com o desfecho dado e agenda a saída da faixa. Só uma resposta
 * completa entra nas médias; interrupções e erros as distorceriam.
 */
const finish = async ($: EngineInterface, outcome: Outcome, counts: boolean): Promise<void> => {
  const now = await $.clock.now()
  const task = await read($, taskAtom)

  if (task === null || task.finishedAt !== null) {
    return
  }

  await update($, taskAtom, () => ({ ...task, finishedAt: now, outcome }))

  if (counts && now - task.startedAt > 5000) {
    const old = await read($, historyAtom)
    const took = now - task.startedAt
    const tasks = old.tasks + 1
    const steps = old.steps + task.done
    const history: History = {
      ...old,
      tasks,
      avgTaskMs: (old.avgTaskMs * old.tasks + took) / tasks,
      steps,
      avgStepMs:
        task.done > 0 && steps > 0
          ? (old.avgStepMs * old.steps + took) / steps
          : old.avgStepMs,
      ...(task.claimedMs !== null && task.claimedMs > 0 ? calibrate(old, took, task.claimedMs) : null),
    }
    await update($, historyAtom, () => history)
    await $.store.set(HISTORY_KEY, history)
  }

  clearLater($, DONE_LINGER_MS)
}

/**
 * Toca o som de conclusão (sounds/sucesso.wav, gerado por scripts/gerar_sucesso.py). No Windows
 * o engine não tem tocador de áudio no terminal, então quem toca é o SoundPlayer do PowerShell;
 * nos outros sistemas, `$.audio.play`. Ficar sem som nunca é erro.
 */
const playDone = async ($: EngineInterface): Promise<void> => {
  try {
    const machine = await $.session.machine()

    if (/windows/i.test(machine.sysname)) {
      const file = `${$.plugin.root}/${DONE_SOUND}`.replace(/\//g, '\\').replace(/'/g, "''")
      await $.process.run(
        ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `(New-Object System.Media.SoundPlayer '${file}').PlaySync()`],
        { timeoutMs: 15_000 },
      )
    } else {
      await $.audio.play({ asset: DONE_SOUND })
    }
  } catch {
    // Sem tocador ou sem permissão: a faixa já diz que acabou.
  }
}

export const register: Register = on => {
  live.isRunning = false
  live.callSeq = 0
  live.ticker = undefined
  live.clearing = undefined

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'report_progress',
      description: GUIDE,
      inputSchema: {
        type: 'object',
        properties: {
          percent: {
            type: 'number',
            description: 'How much of the task is done, 0 to 100. Send 100 when the task is finished.',
          },
          eta_minutes: {
            type: 'number',
            description: 'Minutes still left until the task is finished (0 when it is).',
          },
          label: {
            type: 'string',
            description:
              "A few words on what is being done now, in the person's language.",
          },
        },
        required: ['percent', 'eta_minutes'],
      },
      isDeferred: false,
    })

    const stored = await $.store.get(HISTORY_KEY)

    if (typeof stored === 'object' && stored !== null) {
      await update($, historyAtom, () => ({ ...NO_HISTORY, ...stored }))
    }

    // Uma recarga do mod perde os relógios: retoma o do turno em andamento, encerra uma tarefa
    // que ficou aberta sem turno nenhum e tira a faixa de uma encerrada há tempo.
    const now = await $.clock.now()
    const turn = await read($, turnAtom)
    const task = await read($, taskAtom)

    if (turn !== null) {
      live.isRunning = true
      startTicker($)
    } else if (task !== null && task.finishedAt === null) {
      await finish($, 'ended', false)
    } else if (task !== null && task.finishedAt !== null) {
      clearLater($, task.finishedAt + DONE_LINGER_MS - now)
    }

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const now = await $.clock.now()
    const isNotice = e.origin?.kind === 'task-notification'

    // O aviso de um comando em segundo plano encerra a barra dele; não é um pedido novo.
    if (isNotice) {
      for (const ended of endedTasks(e.text)) await endJob($, ended.id, ended.status)
    }

    const isTask = e.command === undefined && e.text.trim() !== '' && !isNotice && e.isMeta !== true

    // Cada pedido começa uma faixa nova; um recado enviado no meio do trabalho não recomeça a contagem.
    if (isTask && !live.isRunning) {
      live.clearing?.cancel()
      await update($, taskAtom, () => newTask(e.text, now, null))
      await update($, logAtom, () => [])
      // Os trabalhos da tarefa anterior que ainda rodam continuam à vista; os encerrados e os
      // esquecidos há horas saem.
      await update($, jobsAtom, list =>
        list.filter(job => job.endedAt === null && now - job.startedAt < JOB_FORGET_MS),
      )
    }

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      live.isRunning = true
      live.clearing?.cancel()
      startTicker($)
      await update($, turnAtom, () => e.turnId)
      const now = await $.clock.now()

      // A faixa é do turno: este turno fica com a tarefa que o pedido acabou de abrir. Qualquer
      // outra (a encerrada no turno anterior, uma que ficou aberta) sai, e um turno sem pedido
      // (aviso, continuação) só mostra faixa quando o Claude informar progresso.
      await update($, taskAtom, task =>
        task !== null && task.finishedAt === null && task.turnId === null
          ? { ...task, turnId: e.turnId, lastAt: now }
          : null,
      )
    }

    return next(e)
  })

  // Cada subagente iniciado ganha sua própria barra no painel de etapas.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)

    if (started.agentId !== undefined) {
      const job = newJob(started.agentId, 'agent', e.description, await $.clock.now())
      await update($, jobsAtom, list => [...list.filter(one => one.id !== job.id), job].slice(-30))
    }

    return started
  })

  on('tool.call', async ($, e, next) => {
    const input = e as unknown as Readonly<Record<string, unknown>>
    const tool = String(e.tool)
    const agentId = typeof input.agentId === 'string' ? input.agentId : undefined
    const now = await $.clock.now()

    if (agentId === undefined) {
      await update($, taskAtom, task => {
        if (task === null || task.finishedAt !== null) {
          return task
        }

        const change = tool === REPORT_TOOL ? null : planChange(tool, input, task)
        // Uma etapa nova começou quando muda o número de feitas ou a etapa em andamento.
        const isNewStep =
          change?.steps !== undefined &&
          (change.done !== task.done || change.steps.indexOf('in_progress') !== task.steps.indexOf('in_progress'))

        return { ...task, ...change, stepAt: isNewStep ? now : task.stepAt, lastAt: now, tools: task.tools + 1 }
      })
    } else {
      // O plano de um subagente enche a barra dele, não a da tarefa.
      await update($, jobsAtom, list =>
        list.map(job =>
          job.id === agentId && job.endedAt === null
            ? { ...job, ...(tool === REPORT_TOOL ? null : planChange(tool, input, job)), tools: job.tools + 1 }
            : job,
        ),
      )
    }

    // O registro de atividade: cada chamada entra ao começar e é fechada ao terminar.
    const logged = !isBookkeeping(tool)
    live.callSeq += 1
    const id = `${now}-${live.callSeq}`

    if (logged) {
      const agent =
        agentId === undefined
          ? ''
          : (await read($, jobsAtom)).find(job => job.id === agentId)?.title ?? 'Subagente'
      const entry: LogEntry = { id, at: now, tool: toolName(tool), text: describeCall(input), agent, ms: null, isError: false }
      await update($, logAtom, list => [...list, entry].slice(-LOG_KEEP))
    }

    const ran = await next(e)

    if (logged) {
      const end = await $.clock.now()
      const isError = typeof ran.deny === 'string' || ran.isError === true
      await update($, logAtom, list =>
        list.map(entry => (entry.id === id ? { ...entry, ms: end - entry.at, isError } : entry)),
      )
    }

    // Um comando que foi para o segundo plano (pedido ou com ctrl+b) ganha sua barra.
    if (e.tool === 'Bash') {
      const result = (ran as { result?: { backgroundTaskId?: unknown } }).result
      const backgroundId = result?.backgroundTaskId

      if (typeof backgroundId === 'string' && backgroundId !== '') {
        const said = typeof input.description === 'string' ? input.description : ''
        const job = newJob(backgroundId, 'command', said || String(input.command ?? ''), await $.clock.now())
        await update($, jobsAtom, list => [...list.filter(one => one.id !== backgroundId), job].slice(-30))
      }
    }

    return ran
  })

  on('tool.run', { tool: REPORT_TOOL }, async ($, e) => {
    const input = e as unknown as Readonly<Record<string, unknown>>
    const percent = Math.min(100, Math.max(0, Number(input.percent)))
    const minutes = Number(input.eta_minutes)
    const label = typeof input.label === 'string' ? input.label.trim().slice(0, 48) : ''
    const now = await $.clock.now()
    const agentId = typeof input.agentId === 'string' ? input.agentId : undefined

    if (agentId !== undefined) {
      await update($, jobsAtom, list =>
        list.map(job =>
          job.id === agentId && Number.isFinite(percent) ? { ...job, percent } : job,
        ),
      )

      return { result: 'Progress updated.' }
    }

    const turn = await read($, turnAtom)

    await update($, taskAtom, current => {
      // Um aviso num turno que não tem faixa aberta (ou cuja faixa é de outro turno, ou já
      // encerrada) começa uma faixa nova: nada do rótulo nem do percentual antigo passa adiante.
      const isOwn =
        current !== null &&
        current.finishedAt === null &&
        (current.turnId === null || turn === null || current.turnId === turn)
      const task = isOwn ? { ...current, turnId: current.turnId ?? turn } : newTask(label || 'Tarefa', now, turn)

      return {
        ...task,
        percent: Number.isFinite(percent) ? percent : task.percent,
        etaMs:
          Number.isFinite(minutes) && minutes >= 0
            ? minutes * 60_000
            : task.etaMs,
        etaAt: now,
        lastAt: now,
        // A primeira previsão de duração total é a que se compara com a real no fim.
        claimedMs:
          task.claimedMs === null && Number.isFinite(minutes) && minutes > 0
            ? now - task.startedAt + minutes * 60_000
            : task.claimedMs,
        label: label !== '' ? label : task.label,
      }
    })

    if (live.isRunning) {
      live.clearing?.cancel()
    }

    // 100% é o fim da tarefa: a faixa fica verde agora, sem esperar o turno acabar.
    if (percent >= 100) {
      await finish($, 'done', true)
    }

    return { result: 'Progress updated.' }
  })

  on('turn.complete', async ($, e, next) => {
    const fields = e as unknown as Readonly<Record<string, unknown>>

    // Cada execução de um subagente é um turno dele: o fim do turno encerra a barra dele.
    if (typeof fields.agentId === 'string') {
      const status: Job['status'] =
        e.reason === 'answer' ? 'completed' : e.reason === 'aborted' ? 'stopped' : 'failed'
      await endJob($, fields.agentId, status)
    }

    if (fields.agentId === undefined) {
      // O turno principal acabou: a faixa nunca fica "em andamento" depois disso.
      live.isRunning = false
      stopTicker()
      await update($, turnAtom, () => null)
      const task = await read($, taskAtom)

      if (task !== null && task.finishedAt === null) {
        await finish($, outcomeOf(task, e.reason), e.reason === 'answer')
      }

      // O Claude respondeu e parou: toca o som de conclusão sem segurar o fim do turno.
      // Interrompido pela pessoa ou com erro, fica em silêncio.
      if (e.reason === 'answer') {
        void playDone($)
      }
    }

    return next(e)
  })

  // Stop sem turno rodando (ou um turno que não chega a avisar o fim): a faixa não fica aberta.
  on('session.stop', async ($, e, next) => {
    if (!e.isTurnRunning) {
      live.isRunning = false
      stopTicker()
      await update($, turnAtom, () => null)
      await finish($, 'stopped', false)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const task = await read($, taskAtom)
    await read($, tickAtom)

    if (task === null || e.props.hasSurvey) {
      return next(e)
    }

    const clockNow = await $.clock.now()

    // Encerrada há mais que o tempo de exibição (o relógio que a tiraria se perdeu): some.
    if (task.finishedAt !== null && clockNow - task.finishedAt > DONE_LINGER_MS) {
      return next(e)
    }

    const { Box, Button, Progress, Text } = $.ui.resolve(e)
    const history = await read($, historyAtom)
    const jobs = await read($, jobsAtom)
    const log = await read($, logAtom)
    const running = jobs.filter(job => job.endedAt === null && clockNow - job.startedAt < JOB_FORGET_MS).length
    const isDone = task.finishedAt !== null
    const isComplete = task.outcome === 'done'
    const now = task.finishedAt ?? clockNow
    const elapsed = now - task.startedAt
    const isToolRunning = log.some(entry => entry.agent === '' && entry.ms === null)
    const stale = isDone ? null : staleness(task, now, history, isToolRunning)
    // Só a tarefa concluída enche a barra; encerrada, interrompida ou desatualizada fica no
    // último valor firme, sem andar sozinha.
    const fraction = isComplete ? 1 : isDone || stale !== null ? fractionOf(task) : liveFraction(task, now, history)
    const left = isDone || stale !== null ? null : remainingOf(task, now, history)
    // Etapas e percentual aparecem uma vez só, à direita da barra; o rótulo é só o que se faz.
    const figures = [
      task.total > 0 ? `${task.done}/${task.total} etapas` : '',
      fraction === null ? '' : `${Math.round(fraction * 100)}%`,
    ].filter(part => part !== '').join(' · ')
    const what = task.label === '' ? task.title : task.label
    const estimate = left === null ? 'estimando…' : `faltam ${about(left.ms)} (${left.basis})`
    const behind = running > 0 ? ` · ${running} em segundo plano` : ''
    const stopAt = fraction === null ? '' : ` · parou em ${Math.round(fraction * 100)}%`
    const tail =
      task.outcome === 'done'
        ? `Concluída em ${clock(elapsed)}${behind}`
        : task.outcome === 'ended'
          ? `Turno encerrado após ${clock(elapsed)}${stopAt}${behind}`
          : task.outcome === 'stopped'
            ? `Interrompida após ${clock(elapsed)}${behind}`
            : task.outcome === 'failed'
              ? `Falhou após ${clock(elapsed)}${behind}`
              : stale !== null
                ? `Desatualizada: ${stale} · ${clock(elapsed)} decorridos${behind}`
                : `${clock(elapsed)} decorridos · ${estimate}${behind}`

    return (
      <Box flexDirection="column" gap="sm" paddingY="xs">
        <Progress
          label={what}
          value={fraction ?? undefined}
          max={1}
          valueText={figures === '' ? undefined : figures}
          color={isComplete ? 'success' : undefined}
        />
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="md">
          <Text dimColor>{tail}</Text>
          {(task.total > 0 || jobs.length > 0 || log.length > 0) && (
            <Button
              key="steps"
              label="Ver etapas"
              variant="secondary"
              onPress={() => $.ui.open({ id: PANE, title: PANE_TITLE, closeOnEscape: true })}
            />
          )}
        </Box>
      </Box>
    )
  })

  // O painel: as etapas do plano, o registro do que o Claude e os subagentes estão executando
  // e cada trabalho em segundo plano com sua própria barra.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Progress, Text } = $.ui.resolve(e)
    const task = await read($, taskAtom)
    const jobs = await read($, jobsAtom)
    const log = await read($, logAtom)
    const history = await read($, historyAtom)
    await read($, tickAtom)
    const now = await $.clock.now()

    if (task === null && jobs.length === 0 && log.length === 0) {
      return <Text dimColor>Nenhuma tarefa em andamento.</Text>
    }

    const recent = log.slice(-LOG_SHOW)

    return (
      <Box flexDirection="column" gap="lg" padding="sm">
        {task !== null && (
          <Box flexDirection="column" gap="xs">
            <Text bold>{task.title}</Text>
            {task.total === 0 && <Text dimColor>Sem plano de etapas nesta tarefa.</Text>}
            {task.steps.map((step, i) => (
              <Text key={`step-${i}`} dimColor={step === 'completed'} bold={step === 'in_progress'}>
                {STEP_MARK[step] ?? '·'} {task.names[i] || `Etapa ${i + 1}`}
              </Text>
            ))}
          </Box>
        )}
        <Box flexDirection="column" gap="xs">
          <Text bold>Atividade recente</Text>
          {recent.length === 0 && <Text dimColor>Nenhuma ferramenta chamada ainda.</Text>}
          {recent.map(entry => (
            <Text key={`log-${entry.id}`} dimColor={entry.ms !== null && !entry.isError} bold={entry.ms === null}>
              {logLine(entry, now)}
            </Text>
          ))}
        </Box>
        <Box flexDirection="column" gap="md">
          <Text bold>Em segundo plano</Text>
          {jobs.length === 0 && <Text dimColor>Nada rodando em segundo plano.</Text>}
          {jobs.map(job => {
            const fraction = jobFraction(job, now, history)
            const left = jobRemaining(job, now, history)
            const kind = job.kind === 'agent' ? 'Agente' : 'Comando'
            const end = job.endedAt ?? now
            const state =
              job.status === 'completed'
                ? `concluído em ${clock(end - job.startedAt)}`
                : job.status === 'failed'
                  ? `falhou após ${clock(end - job.startedAt)}`
                  : job.status === 'stopped'
                    ? `interrompido após ${clock(end - job.startedAt)}`
                    : `${clock(end - job.startedAt)} decorridos · ${left === null ? 'estimando…' : `faltam ${about(left)}`}`
            const plan = job.total > 0 ? ` · ${job.done}/${job.total} etapas` : ''
            const figures = fraction === null ? undefined : `${Math.round(fraction * 100)}%`
            const tools = job.kind === 'agent' && job.tools > 0 ? ` · ${job.tools} ferramentas` : ''

            return (
              <Box key={`job-${job.id}`} flexDirection="column" gap="xs">
                <Progress
                  label={`${kind}: ${job.title}`}
                  value={fraction ?? undefined}
                  max={1}
                  valueText={figures}
                />
                <Text dimColor>
                  {state}
                  {plan}
                  {tools}
                </Text>
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
