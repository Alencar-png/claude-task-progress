import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import type { History, Job, LogEntry, Task } from '../types'
import { about, calibrate, clock, describeCall, endedTasks, etaFactor, fractionOf, hasWorkLeft, jobFraction, liveFraction, logLine, outcomeOf, planChange, remainingOf, staleness, toolName } from './register'

const NONE: History = { tasks: 0, avgTaskMs: 0, steps: 0, avgStepMs: 0, agents: 0, avgAgentMs: 0, commands: 0, avgCommandMs: 0, etaSamples: 0, etaLogRatio: 0 }
const task = (over: Partial<Task>): Task => ({
  title: 'Corrigir os testes',
  startedAt: 0,
  finishedAt: null,
  outcome: null,
  turnId: null,
  lastAt: 0,
  steps: [],
  names: [],
  done: 0,
  total: 0,
  hasActive: false,
  percent: null,
  etaMs: null,
  etaAt: 0,
  label: '',
  tools: 0,
  stepAt: 0,
  claimedMs: null,
  ...over,
})

test('the plan sets the fraction, an active step counting as half', async () => {
  expect(fractionOf(task({}))).toBe(null)
  expect(fractionOf(task({ done: 2, total: 4 }))).toBe(0.5)
  expect(fractionOf(task({ done: 1, total: 4, hasActive: true }))).toBe(0.375)
  expect(fractionOf(task({ done: 1, total: 4, percent: 60 }))).toBe(0.6)
})

test('the remaining time follows the best signal there is', async () => {
  // O Claude informou 10 min há 4 min, sem percentual: faltam 6.
  const told = task({ etaMs: 600_000, etaAt: 60_000, percent: 0 })
  expect(remainingOf(told, 300_000, NONE)).toEqual({
    ms: 360_000,
    basis: 'estimativa do Claude',
  })

  // Com percentual, o ritmo de até aquele aviso entra na conta (10% em 1 min: 9 min de
  // tarefa toda, faltam 5) e as duas contas se misturam entre 5 e 6 min.
  const mixed = remainingOf(task({ etaMs: 600_000, etaAt: 60_000, percent: 10 }), 300_000, NONE)
  expect(mixed?.basis).toBe('Claude + ritmo atual')
  expect((mixed?.ms ?? 0) > 300_000 && (mixed?.ms ?? 0) < 360_000).toBe(true)

  // Estimativa vencida: volta ao ritmo atual (25% em 5 min -> faltam 15).
  const late = task({ etaMs: 60_000, etaAt: 0, done: 1, total: 4, stepAt: 300_000 })
  expect(remainingOf(late, 300_000, NONE)).toEqual({
    ms: 900_000,
    basis: 'ritmo atual',
  })

  // Sem nada feito ainda: média por etapa das tarefas anteriores.
  const fresh = task({ total: 5 })
  const past: History = { ...NONE, tasks: 3, avgTaskMs: 400_000, steps: 12, avgStepMs: 90_000 }
  expect(remainingOf(fresh, 10_000, past)).toEqual({
    ms: 450_000,
    basis: 'média por etapa',
  })

  expect(remainingOf(task({}), 10_000, NONE)).toBe(null)
})

test('plan tools of the desktop app and the terminal are both read', async () => {
  const items = [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'in_progress' },
    { content: 'c', status: 'pending' },
  ]
  const listed = planChange('mcp__ccd_turn__update_plan', { items }, task({}))
  expect([listed?.total, listed?.done, listed?.hasActive]).toEqual([3, 1, true])
  const advanced = planChange('mcp__ccd_turn__update_plan', { advance: true }, task({ ...listed }))
  expect(advanced?.steps).toEqual(['completed', 'completed', 'in_progress'])
  expect([advanced?.done, advanced?.hasActive]).toEqual([2, true])
  const todos = planChange('TodoWrite', { todos: items }, task({}))
  expect([todos?.total, todos?.done]).toEqual([3, 1])
  expect(planChange('Bash', { command: 'ls' }, task({}))).toBe(null)
})

test('marking a finished step again does not count it twice', async () => {
  const start = task({ ...planChange('x__update_plan', {
    items: [{ status: 'completed' }, { status: 'completed' }, { status: 'in_progress' }, { status: 'pending' }],
  }, task({})) })
  const again = planChange('x__update_plan', { done: [1, 2], start: 3 }, start)
  expect([again?.done, again?.total]).toEqual([2, 4])
  const out = planChange('x__update_plan', { done: [3], start: 4 }, task({ ...again }))
  expect(out?.steps).toEqual(['completed', 'completed', 'completed', 'in_progress'])
})

test('the wrap-up of the desktop app finishes the plan', async () => {
  const open = task({ steps: ['completed', 'completed', 'in_progress'], names: ['a', 'b', 'c'], done: 2, total: 3, hasActive: true, percent: 80 })
  const closed = task({ ...open, ...planChange('mcp__ccd_turn__wrap_up', { recap: 'ok' }, open) })
  expect([closed.done, closed.total, closed.hasActive, closed.percent]).toEqual([3, 3, false, 100])
  expect(hasWorkLeft(closed)).toBe(false)
})

test('the end of a turn always closes the band, saying how it ended', async () => {
  expect(hasWorkLeft(task({ percent: 95 }))).toBe(true)
  expect(hasWorkLeft(task({ done: 3, total: 4 }))).toBe(true)
  expect(hasWorkLeft(task({ percent: 100, done: 4, total: 4 }))).toBe(false)
  // Sem sinal nenhum (resposta curta), o fim do turno é o fim da tarefa.
  expect(outcomeOf(task({}), 'answer')).toBe('done')
  // Trabalho pendente no fim do turno: encerrada, não em pausa nem 100%.
  expect(outcomeOf(task({ percent: 40 }), 'answer')).toBe('ended')
  expect(outcomeOf(task({ percent: 40 }), 'aborted')).toBe('stopped')
  expect(outcomeOf(task({}), 'error')).toBe('failed')
  expect(outcomeOf(task({}), 'refusal')).toBe('failed')
})

test('an open task with no sign of life reads as out of date', async () => {
  const quiet = task({ lastAt: 0 })
  expect(staleness(quiet, 5 * 60_000, NONE, false)).toBe(null)
  expect(staleness(quiet, 11 * 60_000, NONE, false)).toBe('sem sinal há ~11 min')
  // Um comando longo rodando é sinal de vida.
  expect(staleness(quiet, 11 * 60_000, NONE, true)).toBe(null)
  // Disse 4 min; 2 min depois do prazo ainda está na folga, 6 min depois já venceu.
  const told = task({ etaMs: 4 * 60_000, etaAt: 0, lastAt: 9 * 60_000 })
  expect(staleness(told, 6 * 60_000, NONE, false)).toBe(null)
  expect(staleness(told, 10 * 60_000, NONE, false)).toBe('estimativa vencida há ~6 min')
})

test('each tool call reads as one short line of the activity log', async () => {
  expect(toolName('mcp__playwright__browser_click')).toBe('playwright · browser_click')
  expect(toolName('Bash')).toBe('Bash')
  expect(describeCall({ command: 'npm test', description: 'Rodar os testes' })).toBe('Rodar os testes')
  expect(describeCall({ file_path: '/repo/src/app.ts' })).toBe('app.ts')
  expect(describeCall({ file_path: String.raw`C:\repo\src\app.ts` })).toBe('app.ts')
  expect(describeCall({ pattern: 'TODO' })).toBe('TODO')
  const entry: LogEntry = { id: '1', at: 0, tool: 'Bash', text: 'npm test', agent: '', ms: 12_000, isError: false }
  expect(logLine(entry, 0)).toBe('✓ Bash — npm test (12s)')
  expect(logLine({ ...entry, ms: null, agent: 'QA' }, 3000)).toBe('› [QA] Bash — npm test (rodando há 3s)')
  expect(logLine({ ...entry, isError: true }, 0)).toBe('✗ Bash — npm test (12s)')
})

test('times read as a person says them', async () => {
  expect(clock(75_000)).toBe('1min 15s')
  expect(clock(3_900_000)).toBe('1h 05min')
  expect(about(42_000)).toBe('~40s')
  expect(about(360_000)).toBe('~6 min')
  expect(about(4_200_000)).toBe('~1h 10min')
})

const job = (over: Partial<Job>): Job => ({
  steps: [],
  names: [],
  done: 0,
  total: 0,
  hasActive: false,
  percent: null,
  id: 'a1',
  kind: 'agent',
  title: 'Revisar o código',
  startedAt: 0,
  endedAt: null,
  status: 'running',
  tools: 0,
  ...over,
})

test('the plan keeps the name of each step', async () => {
  const items = [
    { content: 'Ler o código', status: 'completed' },
    { content: 'Corrigir', status: 'in_progress' },
  ]
  expect(planChange('x__update_plan', { items }, task({}))?.names).toEqual(['Ler o código', 'Corrigir'])
  const created = planChange('TaskCreate', { subject: 'Testar' }, task({ steps: ['completed'], names: ['Ler'] }))
  expect(created?.names).toEqual(['Ler', 'Testar'])
})

test('each background job fills its own bar', async () => {
  const seen: History = { ...NONE, agents: 2, avgAgentMs: 200_000 }
  // Sem plano: o tempo sobre a média dos anteriores, parado em 95% até acabar.
  expect(jobFraction(job({}), 100_000, seen)).toBe(0.5)
  expect(jobFraction(job({}), 900_000, seen)).toBe(0.95)
  expect(jobFraction(job({}), 100_000, NONE)).toBe(null)
  // O plano do próprio subagente manda na barra dele.
  expect(jobFraction(job({ done: 1, total: 4 }), 100_000, seen)).toBe(0.25)
  expect(jobFraction(job({ endedAt: 5, status: 'completed' }), 100_000, NONE)).toBe(1)
})

test('a task notice ends the commands it names', async () => {
  const text = '<task-notification><task-id>b1x</task-id><status>completed</status></task-notification>' +
    '<task-notification><task-id>b2y</task-id><status>failed</status></task-notification>'
  expect(endedTasks(text)).toEqual([
    { id: 'b1x', status: 'completed' },
    { id: 'b2y', status: 'failed' },
  ])
  expect(endedTasks('nada aqui')).toEqual([])
})

test('the bar keeps moving between reports instead of freezing', async () => {
  // 1 de 4 etapas feita em 2 min, a segunda em andamento desde então.
  const busy = task({ steps: ['completed', 'in_progress', 'pending', 'pending'], done: 1, total: 4, hasActive: true, stepAt: 120_000 })
  const early = liveFraction(busy, 130_000, NONE) ?? 0
  const later = liveFraction(busy, 300_000, NONE) ?? 0
  expect(early > 0.25 && early < 0.3).toBe(true)
  expect(later > early).toBe(true)
  // A etapa em andamento nunca chega à próxima sozinha.
  expect((liveFraction(busy, 10_000_000, NONE) ?? 0) < 0.5).toBe(true)

  // Depois de um percentual dito, a barra anda pelo tempo que falta.
  const said = task({ percent: 30, etaMs: 300_000, etaAt: 60_000 })
  const after = liveFraction(said, 210_000, NONE) ?? 0
  expect(after > 0.5 && after < 0.8).toBe(true)
  // Nunca 100% antes do fim.
  expect((liveFraction(task({ percent: 100 }), 0, NONE) ?? 0) < 1).toBe(true)
})

test('a wild estimate from Claude gives way to the real pace', async () => {
  // Disse 2 h no começo; em 4 min fez 3 de 4 etapas.
  const wild = task({ etaMs: 7_200_000, etaAt: 0, steps: ['completed', 'completed', 'completed', 'in_progress'], done: 3, total: 4, hasActive: true, stepAt: 240_000 })
  const left = remainingOf(wild, 240_000, NONE)
  expect(left?.basis).toBe('Claude + ritmo atual')
  expect((left?.ms ?? 0) < 20 * 60_000).toBe(true)
})

test('estimates are calibrated by how long tasks really took', async () => {
  expect(etaFactor(NONE)).toBe(1)
  // Previu 2 h, levou 5 min, três vezes seguidas: a próxima previsão encolhe muito.
  let seen = NONE
  for (let i = 0; i < 3; i += 1) seen = { ...seen, ...calibrate(seen, 300_000, 7_200_000) }
  expect(etaFactor(seen) < 0.15).toBe(true)
  const told = task({ etaMs: 7_200_000, etaAt: 0 })
  expect(remainingOf(told, 10_000, seen)?.basis).toBe('estimativa do Claude, ajustada')
  expect((remainingOf(told, 10_000, seen)?.ms ?? 0) < 20 * 60_000).toBe(true)
  // Uma tarefa só não manda sozinha.
  const once = { ...NONE, ...calibrate(NONE, 300_000, 7_200_000) }
  expect(etaFactor(once) > 0.15).toBe(true)
})

// --- O ciclo de vida da faixa, pelos eventos que a sessão dispara de verdade. ---

const REPORT = 'mcp__task-progress__report_progress'
const BAND = {
  plugin: 'task-progress',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

/** O que fica beneath dos hooks do mod: o próprio engine, respondendo o mínimo. */
const engine = (on: On): void => {
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.stop', (_, e) => ({ isTurnRunning: e.isTurnRunning }))
  on('tool.call', () => ({ result: {} }))
}

const ask = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
const begin = ($: Engine, turnId: string, text = '') => $.turn.start({ text, turnId })
const end = ($: Engine, turnId: string, reason: 'answer' | 'aborted' = 'answer') =>
  $.turn.complete({ turnId, reason, answer: '', durationMs: 1000, isAborted: reason === 'aborted' })
const report = ($: Engine, percent: number, eta_minutes: number, label: string) =>
  $.tool.run({ tool: REPORT, percent, eta_minutes, label } as never)

/** O texto da faixa agora (rótulo, figura e linha de baixo), ou null quando não há faixa. */
const band = async ($: Engine, surface: 'terminal' | 'desktop'): Promise<string | null> => {
  const ui = await $.ui.mount({ ...BAND, surface })
  const texts = (await ui.findAll({ type: 'Text' })).map(line => line.text)
  await ui.unmount()

  return texts.length === 0 ? null : texts.join(' | ')
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the band closes when the turn ends and a new task starts clean (${surface})`, async ($, on) => {
    const time = mock.clock(on, { now: 1_000_000 })
    engine(on)

    await ask($, 'Ajustar a linha do tempo do CV')
    await begin($, 't1', 'Ajustar a linha do tempo do CV')
    await report($, 40, 15, 'Aguardando o QA da linha do tempo')
    await time.advance(30_000)

    const during = await band($, surface)
    expect(during).toContain('Aguardando o QA da linha do tempo')
    expect(during).toContain('decorridos')

    // O turno acaba sem o Claude mandar 100%: a faixa deixa de dizer que algo está rodando.
    await end($, 't1')
    const after = await band($, surface)
    expect(after).toContain('Turno encerrado após 30s')
    expect(after).toContain('parou em 40%')
    expect(after).not.toContain('decorridos')
    expect(after).not.toContain('Em pausa')

    // Mesmo muito tempo depois nada volta a rodar: a faixa some.
    await time.advance(60_000)
    expect(await band($, surface)).toBe(null)
    await time.advance(60 * 60_000)
    expect(await band($, surface)).toBe(null)

    // O próximo pedido começa uma faixa nova, sem o rótulo nem o percentual antigos.
    await ask($, 'Fazer o deploy')
    await begin($, 't2', 'Fazer o deploy')
    const fresh = await band($, surface)
    expect(fresh).toContain('Fazer o deploy')
    expect(fresh).not.toContain('QA')
    expect(fresh).not.toContain('40%')

    await report($, 10, 5, 'Publicando')
    expect(await band($, surface)).toContain('Publicando')

    // 100% fecha a faixa em verde na hora.
    await report($, 100, 0, 'Publicado')
    expect(await band($, surface)).toContain('Concluída em')
    await end($, 't2')
    expect(await band($, surface)).toContain('Concluída em')
  })

  test(`a turn the person did not type starts a band only when Claude reports (${surface})`, async ($, on) => {
    const time = mock.clock(on, { now: 5_000_000 })
    engine(on)

    await ask($, 'Rodar o QA')
    await begin($, 't1', 'Rodar o QA')
    await report($, 40, 15, 'Aguardando o QA')
    await end($, 't1')

    // Um aviso acorda o Claude logo depois: o turno novo não herda a faixa antiga.
    await time.advance(5000)
    await begin($, 't2')
    expect(await band($, surface)).toBe(null)

    await report($, 70, 3, 'Corrigindo o que o QA achou')
    const own = await band($, surface)
    expect(own).toContain('Corrigindo o que o QA achou')
    expect(own).not.toContain('Aguardando o QA')
    await end($, 't2')
    expect(await band($, surface)).toContain('Turno encerrado')
  })

  test(`a band with no sign of life reads as out of date (${surface})`, async ($, on) => {
    const time = mock.clock(on, { now: 9_000_000 })
    engine(on)

    await ask($, 'Migrar o banco')
    await begin($, 't1', 'Migrar o banco')
    await report($, 20, 4, 'Rodando a migração')
    await time.advance(11 * 60_000)

    const old = await band($, surface)
    expect(old).toContain('Desatualizada')
    expect(old).not.toContain('faltam')
  })

  test(`a Stop at an idle prompt closes a band left open (${surface})`, async ($, on) => {
    mock.clock(on, { now: 2_000_000 })
    engine(on)

    await ask($, 'Gerar o relatório')
    await report($, 30, 5, 'Gerando')
    await $.session.stop({ isTurnRunning: false })
    expect(await band($, surface)).toContain('Interrompida')
  })
}

test('the steps pane logs what is running', async ($, on) => {
  const time = mock.clock(on, { now: 3_000_000 })
  engine(on)

  await ask($, 'Rodar os testes')
  await begin($, 't1', 'Rodar os testes')
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Rodar os testes' } as never)
  await time.advance(1000)
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/app.ts' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'task-progress',
      component: 'Pane',
      requestId: 'task-progress-steps',
      surface,
      props: { title: 'Etapas e atividade', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
    })
    expect(await ui.find({ type: 'Text', text: 'Atividade recente' })).not.toBe(undefined)
    expect((await ui.find({ type: 'Text', text: /Bash/ }))?.text).toBe('✓ Bash — Rodar os testes (0s)')
    expect((await ui.find({ type: 'Text', text: /Read/ }))?.text).toBe('✓ Read — app.ts (0s)')
    await ui.unmount()
  }
})

test('an answered turn plays the done sound; a stopped one stays quiet', async ($, on) => {
  const time = mock.clock(on, { now: 7_000_000 })
  engine(on)
  const played: string[] = []
  on('session.machine', () => ({ value: { sysname: 'Windows_NT', release: '10', machine: 'x86_64', packageManagers: [], runtimes: [] } }))
  on('process.run', (_, e) => {
    played.push(JSON.stringify(e))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await ask($, 'Corrigir o bug')
  await begin($, 't1', 'Corrigir o bug')
  await end($, 't1')
  await time.settle()
  expect(played.length).toBe(1)
  expect(played[0]).toContain('SoundPlayer')
  expect(played[0]).toContain('sucesso.wav')

  await ask($, 'Outra coisa')
  await begin($, 't2', 'Outra coisa')
  await end($, 't2', 'aborted')
  await time.settle()
  expect(played.length).toBe(1)
})
