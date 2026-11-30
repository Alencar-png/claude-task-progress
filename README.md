# task-progress

A Claude Code plugin that shows a live progress bar and a time estimate for every task you give
Claude.

*Plugin para o Claude Code que mostra uma barra de progresso e uma estimativa de tempo, em tempo
real, para cada tarefa passada ao Claude. [Leia em português](#português).*

```
Refatorando os testes · 45% · 3/7 etapas   ████████░░░░░░░░░░
4min 12s decorridos · faltam ~6 min (ritmo atual)
```

A band appears above the prompt for each request and updates every second. The band belongs to
the turn: when Claude's turn ends (or Claude reports 100%) it closes and leaves after 45 seconds,
saying how it ended: `Concluída em …`, `Turno encerrado após … · parou em 40%` (the turn ended with
work left), `Interrompida após …` or `Falhou após …`. It never keeps saying something is running
once Claude has stopped. An open band with no sign of life for 10 minutes, or whose estimate ran
out well past its time, reads `Desatualizada: …` instead of a countdown. The next request, or the
next `report_progress` in a turn of its own, starts a fresh band with nothing carried over.

## Steps and background work

When the task has a plan or something runs in the background, the band shows a **Ver etapas**
button. It opens a pane with:

- each step of the plan, marked done (`✓`), in progress (`›`) or pending (`·`);
- **Atividade recente**: a log of the last tool calls of Claude and its subagents, one line each
  (`✓ Bash — Rodar os testes (12s)`, `› [QA] Read — app.ts (rodando há 3s)`, `✗` for an error);
- each subagent and each background command, with its own progress bar and time estimate.

A job's bar follows its own plan or `report_progress` calls when it has them; otherwise it is the
time elapsed over the average of earlier jobs of the same kind, held at 95% until the job ends.
Background work still running when a turn ends is counted beside the closed band
(`· 1 em segundo plano`) and keeps its own bar in the pane.

```
Agente: Revisar o código                 ██████████░░░░░░  62%
1min 40s decorridos · faltam ~1 min · 2/4 etapas · 18 ferramentas
Comando: Testes da Godot                 ████████████████  100%
concluído em 3min 05s
```

> The band's text is in Portuguese (`decorridos`, `faltam`, `etapas`). The label of the task
> follows the language you write in.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install task-progress --marketplace Alencar-png/claude-task-progress
```

Answer `y` to add the marketplace, then pick a scope (the user scope loads it in every session).

From a shell:

```bash
claude plugin install task-progress --marketplace Alencar-png/claude-task-progress
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then
**Plugins**, **Add marketplace** with `Alencar-png/claude-task-progress`, then **Add plugin**.

## Where the estimate comes from

The plugin uses the best signal available, in this order:

1. **Claude's own estimate.** The plugin registers a `report_progress` tool. Claude calls it at
   the start of a task and at each milestone, with the percent done and the minutes left.
2. **Current pace.** Completed steps of the task list (the desktop app's or the terminal's)
   against the time elapsed.
3. **History.** The average time per step and per task of your earlier tasks, kept between
   sessions.

Claude's estimate is calibrated: at the end of each task the plugin compares the total Claude
first predicted with how long it really took, and scales later estimates by that (`estimativa do
Claude, ajustada`). Once steps are done, Claude's estimate and the current pace are blended on a
log scale, the pace weighing more as the task advances (`Claude + ritmo atual`), so a wild guess
gives way to what is really happening.

The bar keeps moving between reports: the step in progress fills over the time the earlier steps
of the task took (never reaching the next one), and after a reported percent the bar advances by
the time passed over the time passed plus the time left. It stays below 100% until the task ends.

The line says which one is in use: `estimativa do Claude`, `estimativa do Claude, ajustada`,
`Claude + ritmo atual`, `ritmo atual`, `média por etapa` or `média das tarefas`. A message sent in the middle of the work, or a background task's notice, does
not restart the count. Subagents get their own bars in the steps pane instead of moving the main
one.

## Cost and privacy

Claude's estimate costs one short tool call at the start of a task and at each milestone. Nothing
leaves your machine: the history lives in the plugin's local store.

## Development

```bash
claude plugin validate .   # manifest, hooks and types
claude plugin test .       # the tests in hooks/progress.test.ts
claude --plugin-dir .      # run it from this folder, with hot reload
```

The hooks module is `hooks/register.tsx`; the state it keeps is declared in `types/index.d.ts`.

## Português

A cada pedido, uma faixa aparece acima da caixa de mensagem com uma barra de progresso e uma linha
como `4min 12s decorridos · faltam ~6 min (ritmo atual)`, atualizada a cada segundo. A faixa é do
turno: quando o turno do Claude acaba (ou ele informa 100%), ela fecha e some em 45 segundos,
dizendo como terminou (`Concluída em …`, `Turno encerrado após … · parou em 40%`, `Interrompida
após …`, `Falhou após …`); nunca continua dizendo que algo roda depois que o Claude parou. Uma
faixa aberta sem sinal há 10 minutos, ou com a estimativa vencida com folga, aparece como
`Desatualizada: …`. O pedido seguinte, ou um `report_progress` num turno novo, começa uma faixa
nova, sem herdar rótulo nem percentual.

### Instalação

No prompt de uma sessão do Claude Code no terminal:

```
/plugin install task-progress --marketplace Alencar-png/claude-task-progress
```

Responda `y` para adicionar o marketplace e escolha o escopo (o de usuário carrega o plugin em
todas as sessões). No app desktop: **+** ao lado da caixa de mensagem, **Plugins**, **Add
marketplace** com `Alencar-png/claude-task-progress` e depois **Add plugin**.

### Etapas e segundo plano

Quando a tarefa tem um plano ou algo roda em segundo plano, a faixa mostra o botão **Ver etapas**.
Ele abre um painel com cada etapa do plano, a **Atividade recente** (cada ferramenta que o Claude
e os subagentes chamaram, com duração, `›` enquanto roda e `✗` quando falhou) e, para cada
subagente e cada comando em segundo plano, uma barra de progresso própria com a estimativa de tempo.

### De onde vem a estimativa

1. **Estimativa do Claude.** O plugin registra a ferramenta `report_progress`; o Claude a chama no
   começo da tarefa e a cada marco, com o percentual feito e os minutos que faltam.
2. **Ritmo atual.** Etapas concluídas da lista de tarefas contra o tempo decorrido.
3. **Histórico.** Média por etapa e por tarefa das tarefas anteriores, guardada entre sessões.

A estimativa do Claude é calibrada pelas tarefas anteriores (duração real contra a prevista) e,
quando já há etapas feitas, misturada com o ritmo atual, que pesa mais à medida que a tarefa
avança. Entre um aviso e outro a barra continua andando com o tempo, sem chegar a 100% antes do
fim.

A estimativa do Claude custa uma chamada curta de ferramenta no início e a cada marco. Nenhum dado
sai da máquina.

## License

[MIT](LICENSE)
