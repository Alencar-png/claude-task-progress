/** O que um plano informa: o estado e o nome de cada etapa e o percentual dito pelo Claude. */
export type Plan = {
  /** Estado de cada etapa do plano, na ordem ("pending", "in_progress", "completed"). */
  steps: string[]
  /** Nome de cada etapa, na mesma ordem de `steps` ("" quando o plano não deu nome). */
  names: string[]
  /** Etapas do plano concluídas e no total (0 quando não há plano), derivadas de `steps`. */
  done: number
  total: number
  /** Há uma etapa em andamento: conta como meia etapa feita. */
  hasActive: boolean
  /** Percentual informado pelo próprio Claude (0 a 100), se houver. */
  percent: number | null
}

/**
 * Como a tarefa terminou: `done` concluída (100% ou nada pendente), `ended` o turno acabou
 * com trabalho pendente, `stopped` a pessoa interrompeu, `failed` erro ou recusa da API.
 */
export type Outcome = 'done' | 'ended' | 'stopped' | 'failed'

/** A tarefa em andamento (ou a última concluída), como a faixa a desenha. */
export type Task = Plan & {
  /** Começo do pedido, cortado para caber na faixa. */
  title: string
  startedAt: number
  /** null enquanto roda. */
  finishedAt: number | null
  /** Como terminou; null enquanto roda. */
  outcome: Outcome | null
  /** O turno principal a que a tarefa pertence (null até o turno começar). */
  turnId: string | null
  /** Último sinal de vida: um aviso do Claude, uma ferramenta, uma mudança de plano. */
  lastAt: number
  /** Tempo restante informado pelo Claude e quando ele informou. */
  etaMs: number | null
  etaAt: number
  /** O que está sendo feito agora, nas palavras do Claude. */
  label: string
  /** Chamadas de ferramenta da tarefa. */
  tools: number
  /** Quando o plano mudou pela última vez: começo da etapa em andamento. */
  stepAt: number
  /** Duração total que o Claude previu no primeiro aviso (decorrido + restante), para calibrar. */
  claimedMs: number | null
}

/** Um trabalho em segundo plano da tarefa: um subagente ou um comando. */
export type Job = Plan & {
  /** O id do agente, ou o id da tarefa em segundo plano do comando. */
  id: string
  kind: 'agent' | 'command'
  /** A descrição curta do agente ou do comando. */
  title: string
  startedAt: number
  /** null enquanto roda. */
  endedAt: number | null
  status: 'running' | 'completed' | 'failed' | 'stopped'
  /** Chamadas de ferramenta do agente (sempre 0 num comando). */
  tools: number
}

/** Médias das tarefas anteriores, usadas antes de haver outro sinal. */
export type History = {
  tasks: number
  avgTaskMs: number
  steps: number
  avgStepMs: number
  /** Duração média dos subagentes e dos comandos em segundo plano concluídos. */
  agents: number
  avgAgentMs: number
  commands: number
  avgCommandMs: number
  /** Quantas previsões do Claude já foram comparadas com a duração real. */
  etaSamples: number
  /** Média do logaritmo de (duração real / duração prevista pelo Claude); 0 = acerta. */
  etaLogRatio: number
}

/** Uma linha do registro de atividade: uma chamada de ferramenta do Claude ou de um subagente. */
export type LogEntry = {
  /** Id da chamada, para fechar a linha quando ela termina. */
  id: string
  at: number
  /** Nome curto da ferramenta ("Bash", "Edit", "playwright · navigate"). */
  tool: string
  /** O que ela faz: a descrição, o comando, o arquivo. */
  text: string
  /** Título do subagente que chamou; "" no turno principal. */
  agent: string
  /** Duração, quando terminou; null enquanto roda. */
  ms: number | null
  isError: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'task-progress': {
      task: Shaped<Task | null>
      /** O turno principal em andamento; null entre turnos. Sobrevive a uma recarga do mod. */
      turn: Shaped<string | null>
      log: Shaped<LogEntry[]>
      jobs: Shaped<Job[]>
      tick: number
      history: Shaped<History>
    }
  }
}
