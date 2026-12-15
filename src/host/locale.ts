/**
 * Resolve DSH Host's active locale and localize built-in permission presets,
 * agent presets, and selection labels without overwriting user-authored copy.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Choice } from './options.js'
import { record } from './types.js'

export const DSH_LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] as const
export type DshLocale = typeof DSH_LOCALES[number]

const DSH_LOCALE_SET: ReadonlySet<string> = new Set(DSH_LOCALES)

/** Normalize a BCP-47 / POSIX locale tag (e.g. `zh-CN`, `en_US`) to one of DSH's 8 built-in locales. */
export function normalizeDshLocale(raw: string | undefined): DshLocale | undefined {
  if (!raw) return undefined
  const primary = raw.trim().toLowerCase().split(/[-_]/u)[0]
  return primary && DSH_LOCALE_SET.has(primary) ? (primary as DshLocale) : undefined
}

function systemLocale(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return undefined
  }
}

/**
 * Read DSH's configured locale preference (`settings` namespace `locale`, field `preference`),
 * falling back to the host OS locale when set to follow system/browser.
 */
export function resolveHostLocale(ctx: Context, fallbackRaw?: string): DshLocale {
  try {
    const settings = (ctx as unknown as { get(name: string): unknown }).get('settings') as {
      describe?(options?: { redactSecrets?: boolean }): readonly { ns?: unknown, value?: unknown }[]
    } | undefined
    const entries = settings?.describe?.({ redactSecrets: true })
    if (Array.isArray(entries)) {
      const localeEntry = entries.find(entry => record(entry).ns === 'locale')
      const pref = record(record(localeEntry).value).preference
      if (typeof pref === 'string') {
        const matched = normalizeDshLocale(pref)
        if (matched) return matched
      }
    }
  } catch {
    // Fall back to host OS locale when settings service is unavailable or reloading.
  }
  return normalizeDshLocale(fallbackRaw ?? systemLocale()) ?? 'en'
}

// ── Built-in Permission Presets (aligned with @deepseek-ai/dsh-client-ui-permission-presets) ──

type BuiltInPermissionId = 'read-only' | 'workspace-write' | 'danger-full-access' | 'auto'

interface PermissionCopy {
  readonly label: string
  readonly description?: string
}

const PERMISSION_LABELS: Record<DshLocale, Record<BuiltInPermissionId, PermissionCopy>> = {
  zh: {
    'read-only': {
      label: '仅可查看',
      description: '仅允许读取工作区文件，不修改文件也不执行修改类操作。',
    },
    'workspace-write': {
      label: '工作区内修改',
      description: '可在工作区和允许的临时目录内写入；超出范围的重试需要审批。',
    },
    'danger-full-access': {
      label: '完全权限',
      description: '拥有完整文件与命令访问权限，无需审批提示。',
    },
    auto: {
      label: '自动审查',
      description: '无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。',
    },
  },
  en: {
    'read-only': {
      label: 'Read Only',
      description: 'Read files without editing or executing modifying operations.',
    },
    'workspace-write': {
      label: 'Workspace Write',
      description: 'Write inside the workspace and permitted temporary directories; wider retries require approval.',
    },
    'danger-full-access': {
      label: 'Full access',
      description: 'Full file access without approval prompts.',
    },
    auto: {
      label: 'Auto review',
      description: 'Run without a sandbox after an experimental same-model review of every native tool call and PTC inner call.',
    },
  },
  ja: {
    'read-only': { label: '読み取り専用' },
    'workspace-write': { label: 'ワークスペース書き込み' },
    'danger-full-access': { label: 'フルアクセス' },
    auto: {
      label: '自動認可レビュー',
      description: 'すべてのネイティブツール呼び出しと PTC 内部呼び出しを実験的な同一モデルでレビューしたうえで、サンドボックスなしで実行します。',
    },
  },
  es: {
    'read-only': { label: 'Sólo lectura' },
    'workspace-write': { label: 'Escritura en el espacio de trabajo' },
    'danger-full-access': { label: 'Acceso completo' },
    auto: {
      label: 'Auto review',
      description: 'Ejecute sin una zona de pruebas después de una revisión experimental del mismo modelo de cada llamada de herramienta nativa y llamada interna PTC.',
    },
  },
  fr: {
    'read-only': { label: 'Lecture seule' },
    'workspace-write': { label: "Écriture dans l'espace de travail" },
    'danger-full-access': { label: 'Accès complet' },
    auto: {
      label: 'Auto review',
      description: "Exécutez sans bac à sable après un examen expérimental sur le même modèle de chaque appel d'outil natif et appel interne PTC.",
    },
  },
  de: {
    'read-only': { label: 'Nur lesen' },
    'workspace-write': { label: 'Arbeitsbereich schreiben' },
    'danger-full-access': { label: 'Voller Zugriff' },
    auto: {
      label: 'Auto review',
      description: 'Ausführung ohne Sandbox nach einer experimentellen, modellgleichen Überprüfung jedes nativen Toolaufrufs und PTC-Innenaufrufs.',
    },
  },
  ru: {
    'read-only': { label: 'Только чтение' },
    'workspace-write': { label: 'Запись в рабочей области' },
    'danger-full-access': { label: 'Полный доступ' },
    auto: {
      label: 'Auto review',
      description: 'Запуск без песочницы после экспериментальной проверки одной и той же модели каждого вызова встроенного инструмента и внутреннего вызова PTC.',
    },
  },
  pt: {
    'read-only': { label: 'Somente leitura' },
    'workspace-write': { label: 'Gravação no espaço de trabalho' },
    'danger-full-access': { label: 'Acesso total' },
    auto: {
      label: 'Auto review',
      description: 'Execute sem um sandbox após uma revisão experimental do mesmo modelo de cada chamada de ferramenta nativa e PTC chamada interna.',
    },
  },
}

/** Host-side default English descriptions shipped by `@deepseek-ai/dsh-permission-presets`. */
const BUILTIN_PERMISSION_HOST_DESCS: Readonly<Partial<Record<BuiltInPermissionId, ReadonlySet<string>>>> = {
  'workspace-write': new Set([
    'Write inside the workspace and permitted temporary directories; wider retries require approval.',
  ]),
  'danger-full-access': new Set([
    'Full file access without approval prompts.',
  ]),
  auto: new Set([
    'Run without a sandbox after an experimental same-model review of every native tool call and PTC inner call.',
  ]),
}

function isBuiltInPermissionId(id: string): id is BuiltInPermissionId {
  return id === 'read-only' || id === 'workspace-write' || id === 'danger-full-access' || id === 'auto'
}

/** Match DSH's `displayPresetName`: title-case conventional kebab-case ids, leave custom text intact. */
function displayPresetName(name: string): string {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/u.test(name)) return name
  return name.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/**
 * Localize a DSH permission preset while preserving custom deployment/user labels and descriptions.
 */
export function localizePermissionPreset(
  id: string,
  rawName: string | undefined,
  rawDescription: string | undefined,
  locale: DshLocale,
): Choice {
  const effectiveName = rawName?.trim() ? rawName : id
  if (isBuiltInPermissionId(id)) {
    const enLabel = PERMISSION_LABELS.en[id].label
    const copy = PERMISSION_LABELS[locale][id]
    const useLocalizedName = effectiveName === id || effectiveName === enLabel
    const name = useLocalizedName ? copy.label : displayPresetName(effectiveName)
    const isDefaultHostDesc = !rawDescription || BUILTIN_PERMISSION_HOST_DESCS[id]?.has(rawDescription) === true
    const description = isDefaultHostDesc ? (copy.description ?? rawDescription) : rawDescription
    return { id, name, ...(description ? { description } : {}) }
  }
  return {
    id,
    name: displayPresetName(effectiveName),
    ...(rawDescription ? { description: rawDescription } : {}),
  }
}

// ── Built-in Agent Presets (aligned with @deepseek-ai/dsh-agent-preset-registry & ui-agent-preset) ──

type BuiltInAgentPresetId = 'standard' | 'chat' | 'ptc' | 'minimal' | 'cordis'

interface PresetCopy {
  readonly name: string
  readonly description: string
}

const AGENT_PRESET_LABELS: Record<DshLocale, Record<BuiltInAgentPresetId, PresetCopy>> = {
  zh: {
    standard: {
      name: '标准模式',
      description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
    },
    chat: {
      name: '聊天模式',
      description: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
    },
    ptc: {
      name: 'PTC 模式',
      description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    },
    minimal: {
      name: '极简模式',
      description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    },
    cordis: {
      name: '创造模式',
      description: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
    },
  },
  en: {
    standard: {
      name: 'Standard mode',
      description: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
    },
    chat: {
      name: 'Chat mode',
      description: 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.',
    },
    ptc: {
      name: 'PTC mode',
      description: 'Includes all Standard mode capabilities. Better suited to tasks that call tools in batches and then filter, organize, deduplicate, count, or summarize the results.',
    },
    minimal: {
      name: 'Minimal mode',
      description: 'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
    },
    cordis: {
      name: 'Creator mode',
      description: 'Customize DSH through conversation. Let the agent write plugins that add features or UI, or combine tools and prompts to create your own mode.',
    },
  },
  ja: {
    standard: {
      name: '標準モード',
      description: 'コード、ファイル、情報を扱います。検索、編集、ターミナルコマンドなどのツールを必要に応じて利用でき、ほとんどのタスクに適しています。',
    },
    chat: {
      name: 'チャットモード',
      description: 'DeepSeek ウェブ版に近い会話体験です。必要に応じてウェブ検索やリンクの読み取りを行って回答します。ファイルの読み書きやコマンドの実行は行いません。',
    },
    ptc: {
      name: 'PTC モード',
      description: '標準モードのすべての機能を含みます。ツールを一括で呼び出し、その結果を絞り込み、整理、重複排除、集計、要約するタスクに適しています。',
    },
    minimal: {
      name: '最小モード',
      description: 'エージェントはターミナルと画像読み取りを使用し、コンテキスト圧縮にも対応します。基本的な性能のテストや比較に役立ちます。',
    },
    cordis: {
      name: 'クリエイターモード',
      description: '会話を通じて DSH をカスタマイズします。機能や UI を追加するプラグインをエージェントに書かせたり、ツールとプロンプトを組み合わせて独自のモードを作成したりできます。',
    },
  },
  es: {
    standard: {
      name: 'Modo estándar',
      description: 'Trabaje con código, archivos e información. Adecuado para la mayoría de las tareas, con búsqueda, edición, comandos de terminal y otras herramientas disponibles según sea necesario.',
    },
    chat: {
      name: 'Modo chat',
      description: 'Una conversación parecida a la de DeepSeek en la web. El agente busca en la web y lee enlaces cuando hace falta; no lee ni modifica archivos ni ejecuta comandos.',
    },
    ptc: {
      name: 'Modo PTC',
      description: 'Incluye todas las capacidades del modo Estándar. Más adecuado para tareas que llaman a herramientas en lotes y luego filtran, organizan, deduplican, cuentan o resumen los resultados.',
    },
    minimal: {
      name: 'Modo mínimo',
      description: 'El agente utiliza un terminal y lectura de imágenes, con compactación de contexto. Útil para probar y comparar su rendimiento básico.',
    },
    cordis: {
      name: 'Modo creador',
      description: 'Personaliza DSH a través de la conversación. Deje que el agente escriba complementos que agreguen funciones o interfaz de usuario, o combine herramientas e indicaciones para crear su propio modo.',
    },
  },
  fr: {
    standard: {
      name: 'Mode standard',
      description: 'Travaillez avec du code, des fichiers et des informations. Convient à la plupart des tâches, avec recherche, édition, commandes de terminal et autres outils disponibles selon les besoins.',
    },
    chat: {
      name: 'Mode discussion',
      description: "Une conversation proche de celle de DeepSeek sur le web. L'agent recherche sur le web et lit des liens au besoin ; il ne lit ni ne modifie de fichiers et n'exécute aucune commande.",
    },
    ptc: {
      name: 'Mode PTC',
      description: 'Inclut toutes les fonctionnalités du mode Standard. Mieux adapté aux tâches qui appellent des outils par lots, puis filtrent, organisent, dédupliquent, comptent ou résument les résultats.',
    },
    minimal: {
      name: 'Mode minimal',
      description: "L'agent utilise un terminal et une lecture d'image, avec compactage du contexte. Utile pour tester et comparer ses performances de base.",
    },
    cordis: {
      name: 'Mode Créateur',
      description: "Personnalisez DSH via la conversation. Laissez l'agent écrire des plugins qui ajoutent des fonctionnalités ou une interface utilisateur, ou combinez des outils et des invites pour créer votre propre mode.",
    },
  },
  de: {
    standard: {
      name: 'Standardmodus',
      description: 'Arbeiten Sie mit Code, Dateien und Informationen. Geeignet für die meisten Aufgaben, da bei Bedarf Suche, Bearbeitung, Terminalbefehle und andere Tools verfügbar sind.',
    },
    chat: {
      name: 'Chatmodus',
      description: 'Eine Unterhaltung ähnlich wie mit DeepSeek im Web. Der Agent sucht bei Bedarf im Web und liest Links; er liest und ändert keine Dateien und führt keine Befehle aus.',
    },
    ptc: {
      name: 'PTC-Modus',
      description: 'Beinhaltet alle Funktionen des Standardmodus. Besser geeignet für Aufgaben, bei denen Tools stapelweise aufgerufen und die Ergebnisse dann gefiltert, organisiert, dedupliziert, gezählt oder zusammengefasst werden.',
    },
    minimal: {
      name: 'Minimalmodus',
      description: 'Der Agent verwendet ein Terminal und das Lesen von Bildern mit Kontextkomprimierung. Nützlich zum Testen und Vergleichen der Grundleistung.',
    },
    cordis: {
      name: 'Erstellermodus',
      description: 'Passen Sie DSH durch Gespräche an. Lassen Sie den Agenten Plugins schreiben, die Funktionen oder Benutzeroberflächen hinzufügen, oder kombinieren Sie Tools und Eingabeaufforderungen, um Ihren eigenen Modus zu erstellen.',
    },
  },
  ru: {
    standard: {
      name: 'Стандартный режим',
      description: 'Работайте с кодом, файлами и информацией. Подходит для большинства задач, с поиском, редактированием, командами терминала и другими инструментами, доступными по мере необходимости.',
    },
    chat: {
      name: 'Режим чата',
      description: 'Диалог, близкий к DeepSeek в веб-версии. Агент при необходимости ищет в интернете и читает ссылки; он не читает и не изменяет файлы и не выполняет команды.',
    },
    ptc: {
      name: 'Режим PTC',
      description: 'Включает все возможности стандартного режима. Лучше подходит для задач, которые вызывают инструменты в пакетном режиме, а затем фильтруют, организуют, дедуплицируют, подсчитывают или суммируют результаты.',
    },
    minimal: {
      name: 'Минимальный режим',
      description: 'Агент использует терминал и чтение изображений со сжатием контекста. Полезно для тестирования и сравнения его базовой производительности.',
    },
    cordis: {
      name: 'Режим автора',
      description: 'Настройте DSH через разговор. Позвольте агенту писать плагины, которые добавляют функции или пользовательский интерфейс, или комбинируйте инструменты и подсказки для создания собственного режима.',
    },
  },
  pt: {
    standard: {
      name: 'Modo padrão',
      description: 'Trabalhe com código, arquivos e informações. Adequado para a maioria das tarefas, com pesquisa, edição, comandos de terminal e outras ferramentas disponíveis conforme necessário.',
    },
    chat: {
      name: 'Modo de conversa',
      description: 'Uma conversa parecida com a do DeepSeek na web. O agente pesquisa na web e lê links quando necessário; ele não lê nem altera arquivos e não executa comandos.',
    },
    ptc: {
      name: 'Modo PTC',
      description: 'Inclui todos os recursos do modo Padrão. Mais adequado para tarefas que chamam ferramentas em lotes e depois filtram, organizam, desduplicam, contam ou resumem os resultados.',
    },
    minimal: {
      name: 'Modo mínimo',
      description: 'O agente utiliza terminal e leitura de imagens, com compactação de contexto. Útil para testar e comparar seu desempenho básico.',
    },
    cordis: {
      name: 'Modo criador',
      description: 'Personalize DSH por meio de conversa. Deixe o agente escrever plug-ins que adicionem recursos ou UI, ou combine ferramentas e prompts para criar seu próprio modo.',
    },
  },
}

function isBuiltInAgentPresetId(id: string): id is BuiltInAgentPresetId {
  return id === 'standard' || id === 'chat' || id === 'ptc' || id === 'minimal' || id === 'cordis'
}

/**
 * Localize a shipped DSH agent preset (`name === undefined` or matching its raw id),
 * while never translating user-authored preset names or descriptions.
 */
export function localizeAgentPreset(
  preset: { readonly id: string, readonly name?: string | undefined, readonly description?: string | undefined },
  locale: DshLocale,
): Choice {
  const isShipped = isBuiltInAgentPresetId(preset.id) && (preset.name === undefined || preset.name === preset.id)
  if (isShipped) {
    const copy = AGENT_PRESET_LABELS[locale][preset.id]
    return {
      id: preset.id,
      name: copy.name,
      description: preset.description ?? copy.description,
    }
  }
  return {
    id: preset.id,
    name: preset.name ?? preset.id,
    ...(preset.description ? { description: preset.description } : {}),
  }
}

// ── Selection & Slot Labels ──────────────────────────────────────────────────

export interface SelectionLabels {
  readonly model: string
  readonly effort: string
  readonly effortDefault: string
  readonly permission: string
  readonly preset: string
  readonly presetLockedReason: string
  readonly plan: string
  readonly team: string
  readonly teamDescription: string
  readonly on: string
  readonly off: string
  readonly subagentFallback: string
  readonly backgroundTaskFallback: string
  readonly stopping: string
}

const SELECTION_LABELS: Record<DshLocale, SelectionLabels> = {
  zh: {
    model: '模型',
    effort: '推理强度',
    effortDefault: '默认',
    permission: '权限',
    preset: 'Agent 模式',
    presetLockedReason: '只能在发送第一条消息前选择。',
    plan: '计划模式',
    team: '智能体团队协作',
    teamDescription: '开启后 Agent 可以组建子 Agent 团队，用共享任务板分工协作；会话开始后关闭可能影响缓存复用，增加后续 token 用量。',
    on: '开启',
    off: '关闭',
    subagentFallback: '子代理',
    backgroundTaskFallback: '后台任务',
    stopping: '正在停止',
  },
  en: {
    model: 'Model',
    effort: 'Reasoning effort',
    effortDefault: 'Default',
    permission: 'Permission',
    preset: 'Agent preset',
    presetLockedReason: 'Can only be selected before the first message.',
    plan: 'Plan mode',
    team: 'Agent teams',
    teamDescription: 'Allow the agent to coordinate a team of subagents with a shared task board; turning it off mid-session may reduce prompt-cache reuse and increase token usage.',
    on: 'On',
    off: 'Off',
    subagentFallback: 'Subagent',
    backgroundTaskFallback: 'Background task',
    stopping: 'Stopping',
  },
  ja: {
    model: 'モデル',
    effort: '推論レベル',
    effortDefault: '既定',
    permission: '権限',
    preset: 'エージェントプリセット',
    presetLockedReason: '最初のメッセージを送信する前にのみ選択できます。',
    plan: 'プランモード',
    team: 'エージェントチーム',
    teamDescription: '有効にすると、エージェントは共有タスクボードを使ってサブエージェントチームと連携できます。途中で無効にするとキャッシュ再利用が低下し、トークン消費が増える場合があります。',
    on: 'オン',
    off: 'オフ',
    subagentFallback: 'サブエージェント',
    backgroundTaskFallback: 'バックグラウンドタスク',
    stopping: '停止中',
  },
  es: {
    model: 'Modelo',
    effort: 'Esfuerzo de razonamiento',
    effortDefault: 'Predeterminado',
    permission: 'Permiso',
    preset: 'Ajustes preestablecidos del agente',
    presetLockedReason: 'Solo se puede seleccionar antes del primer mensaje.',
    plan: 'Modo de plan',
    team: 'Equipos de agentes',
    teamDescription: 'Permite que el agente coordine un equipo de subagentes con un tablero de tareas compartido; desactivarlo a mitad de la sesión puede reducir la reutilización de caché y aumentar el consumo de tokens.',
    on: 'Activado',
    off: 'Desactivado',
    subagentFallback: 'Subagente',
    backgroundTaskFallback: 'Tarea en segundo plano',
    stopping: 'Deteniendo',
  },
  fr: {
    model: 'Modèle',
    effort: 'Effort de raisonnement',
    effortDefault: 'Par défaut',
    permission: 'Autorisation',
    preset: "Préréglage d'agent",
    presetLockedReason: 'Ne peut être sélectionné qu’avant le premier message.',
    plan: 'Mode plan',
    team: "Équipes d'agents",
    teamDescription: "Permet à l'agent de coordonner une équipe de sous-agents avec un tableau de tâches partagé ; le désactiver en cours de session peut réduire la réutilisation du cache et augmenter la consommation de jetons.",
    on: 'Activé',
    off: 'Désactivé',
    subagentFallback: 'Sous-agent',
    backgroundTaskFallback: 'Tâche en arrière-plan',
    stopping: 'Arrêt en cours',
  },
  de: {
    model: 'Modell',
    effort: 'Denkaufwand',
    effortDefault: 'Standard',
    permission: 'Berechtigung',
    preset: 'Agentenvoreinstellung',
    presetLockedReason: 'Kann nur vor der ersten Nachricht ausgewählt werden.',
    plan: 'Planmodus',
    team: 'Agententeams',
    teamDescription: 'Ermöglicht dem Agenten, ein Team aus Unteragenten über ein gemeinsames Aufgabenboard zu koordinieren; das Deaktivieren während einer Sitzung kann die Cache-Wiederverwendung verringern und den Token-Verbrauch erhöhen.',
    on: 'Ein',
    off: 'Aus',
    subagentFallback: 'Unteragent',
    backgroundTaskFallback: 'Hintergrundaufgabe',
    stopping: 'Wird gestoppt',
  },
  ru: {
    model: 'Модель',
    effort: 'Уровень рассуждения',
    effortDefault: 'По умолчанию',
    permission: 'Разрешения',
    preset: 'Настройка агента',
    presetLockedReason: 'Можно выбрать только до первого сообщения.',
    plan: 'Режим плана',
    team: 'Команды агентов',
    teamDescription: 'Позволяет агенту координировать команду подагентов через общую доску задач; отключение в середине сеанса может снизить повторное использование кэша и увеличить расход токенов.',
    on: 'Вкл',
    off: 'Выкл',
    subagentFallback: 'Подагент',
    backgroundTaskFallback: 'Фоновая задача',
    stopping: 'Остановка',
  },
  pt: {
    model: 'Modelo',
    effort: 'Esforço de raciocínio',
    effortDefault: 'Padrão',
    permission: 'Permissão',
    preset: 'Predefinição de agente',
    presetLockedReason: 'Só pode ser selecionado antes da primeira mensagem.',
    plan: 'Modo de plano',
    team: 'Equipes de agentes',
    teamDescription: 'Permite que o agente coordene uma equipe de subagentes com um quadro de tarefas compartilhado; desativá-lo no meio da sessão pode reduzir a reutilização de cache e aumentar o uso de tokens.',
    on: 'Ativado',
    off: 'Desativado',
    subagentFallback: 'Subagente',
    backgroundTaskFallback: 'Tarefa em segundo plano',
    stopping: 'Parando',
  },
}

export function selectionLabels(locale: DshLocale = 'zh'): SelectionLabels {
  return SELECTION_LABELS[locale]
}
