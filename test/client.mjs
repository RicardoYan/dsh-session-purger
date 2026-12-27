// Offline self-test for the browser half. No DOM and no React: the bundle is
// loaded through a fake `window.__ModuleLoader__`, and components are driven by
// a minimal hook runtime — enough to prove the dialog closes before the Host
// answers, that purges run one at a time, and that outcomes reach the Toast.
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

let passed = 0
let failed = 0
const check = (label, condition) => {
  condition ? passed++ : failed++
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}`)
}

// --- minimal hook runtime ----------------------------------------------------

const state = []
const deps = []
const cleanups = []
let cursor = 0
let dirty = false
let effects = []

const React = {
  Fragment: 'Fragment',
  // Real React keeps an explicit `children` prop when no variadic child is
  // supplied; overriding it unconditionally would hide every text label.
  createElement: (type, props, ...children) => ({
    type,
    props: children.length === 0 ? { ...props } : { ...props, children },
  }),
  useState(initial) {
    const slot = cursor++
    if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
    return [state[slot], (next) => ((state[slot] = next), (dirty = true))]
  },
  useEffect(fn, next) {
    const slot = cursor++
    const previous = deps[slot]
    const changed = previous === undefined || next === undefined || next.length !== previous.length || next.some((value, index) => value !== previous[index])
    if (!changed) return
    deps[slot] = next
    effects.push(() => {
      cleanups[slot]?.()
      cleanups[slot] = fn()
    })
  },
  useSyncExternalStore(_subscribe, get) {
    return get()
  },
}

/** Render one component until its state settles, running pending effects. */
function render(component, props) {
  for (let round = 0; round < 20; round += 1) {
    dirty = false
    cursor = 0
    effects = []
    const element = component(props)
    const pending = effects
    effects = []
    for (const effect of pending) effect()
    if (!dirty) return element
  }
  throw new Error('render did not settle')
}

/** Walk every child-bearing prop, `footer` and `description` included. */
function findAll(element, type) {
  const found = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) return node.forEach(walk)
    if (typeof node !== 'object') return
    if (node.type === type) found.push(node)
    for (const value of Object.values(node.props)) walk(value)
  }
  walk(element)
  return found
}

/** The first node of `type` labelled `label`. */
function find(element, type, label) {
  return findAll(element, type).find((node) => node.props.children === label)
}

// --- fake browser ------------------------------------------------------------

const primitives = { Modal: 'Modal', Button: 'Button', Toast: 'Toast', IconWarningOutlineRegular: 'IconWarningOutlineRegular' }
const localStorage = (() => {
  const entries = new Map()
  return {
    get length() {
      return entries.size
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    removeItem: (key) => void entries.delete(key),
    setItem: (key, value) => void entries.set(key, value),
  }
})()

/** Every purge the bundle requested, in order. */
const calls = []
let answer
let previewNumber = 0
const preview = (sessionId, subagents = 0) => ({
  status: 200, data: { ok: true, dryRun: true, subagents, confirmation: `${sessionId}:${++previewNumber}` },
})

const fetch = async (_url, init) => {
  const body = JSON.parse(init.body)
  calls.push(body)
  const reply = await answer(body)
  return { ok: reply.status === 200, status: reply.status, json: async () => reply.data }
}

let registration
const sandbox = { window: { __ModuleLoader__: { load: (value) => (registration = value) } }, fetch, localStorage, console: { warn() {}, error() {} } }
vm.createContext(sandbox)
vm.runInContext(await readFile(join(ROOT, 'lib', 'client.js'), 'utf8'), sandbox)

const bundle = registration.factory((id) => {
  if (id === 'react') return React
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  throw new Error(`unexpected require: ${id}`)
})

// --- fake client context -----------------------------------------------------

const dictionaries = {}
let locale = 'en'
let menu
const registrations = {}
const ctx = {
  effect: (fn) => fn(),
  get: () => undefined,
  locale: {
    register: (ns, dicts) => ((dictionaries[ns] = dicts), () => {}),
    bind: (ns) => (key, params) =>
      params === undefined
        ? dictionaries[ns][locale][key]
        : Object.entries(params).reduce((out, [name, value]) => out.replace(`{${name}}`, String(value)), dictionaries[ns][locale][key]),
  },
  inject: (_names, fn) => fn({ contextMenus: { register: (entry) => void (menu = entry) } }),
  slots: {
    inject: (_name, generator) => {
      for (const entry of generator()) registrations[entry.id] = entry
    },
    register: (options, component) => ({ id: options.id, options, component }),
  },
}

bundle.apply(ctx)

check('both overlay seats register', Object.keys(registrations).sort().join(',') === 'dsh-session-purger.confirm,dsh-session-purger.notice')
check('all eight dictionaries register', Object.keys(dictionaries['dsh-session-purger']).length === 8)

const dialogSlot = registrations['dsh-session-purger.confirm']
const toastSlot = registrations['dsh-session-purger.notice']
// The framework adds the locale seat; the fake context binds the same shape.
const t = ctx.locale.bind('dsh-session-purger')
const dialogProps = { ...dialogSlot.options.inject(), t }
const toastProps = { ...toastSlot.options.inject(), t }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const dialog = () => render(dialogSlot.component, dialogProps)
const action = tree => find(tree, 'Button', t('dialog.action'))
const liveCalls = () => calls.filter(call => call.dryRun !== true)
const open = id => menu.resolve({ sessionId: id })[0].run()
const settlePreview = async () => { dialog(); await tick(); return dialog() }

// --- the menu entry ----------------------------------------------------------

const entry = menu.resolve({ sessionId: 'A', displayTitle: 'demo' })[0]
check('menu registration sits right below archive', menu.order === 601 && menu.target === 'session')
check('menu entry stays in the footer beside archive', entry.afterContent === true)
check('menu entry is danger-styled', entry.danger === true)
check('menu entry labels come from the dictionary', entry.label === 'Delete session')

entry.run()
check('menu opens the dialog on its target', dialogProps.store.get()?.sessionId === 'A')

// --- confirming closes the dialog before the Host answers --------------------

const held = []
const expected = new Map()
answer = async (body) => {
  if (body.dryRun === true) {
    const reply = preview(body.sessionId, 2)
    expected.set(body.sessionId, reply.data.confirmation)
    return reply
  }
  await new Promise((resolve) => held.push(resolve))
  return { status: 200, data: { ok: true, removed: [body.sessionId], leftover: [] } }
}

let tree = dialog()
check('dialog renders while a target is pending', tree !== null)
check('the confirmation names the selected session', tree.props.title === 'Permanently delete “demo”?')
check('the action stays disabled while checking', action(tree).props.disabled)
action(tree).props.onClick()
check('clicking while checking cannot purge', liveCalls().length === 0)
await tick()
tree = dialog()
const confirm = action(tree)
check('the verified preview enables the action', !confirm.props.disabled)

confirm.props.onClick()
check('confirming closes the dialog at once', dialogProps.store.get() === null)
check('the purge is still in flight', calls.filter((call) => call.dryRun !== true).length === 1)
confirm.props.onClick()

// --- purges run one at a time ------------------------------------------------

menu.resolve({ sessionId: 'B', displayTitle: 'other' })[0].run()
tree = await settlePreview()
find(tree, 'Button', 'Delete permanently').props.onClick()
check('a second target queues a second purge', calls.filter((call) => call.dryRun !== true).length === 1)

held.shift()()
await new Promise((resolve) => setTimeout(resolve, 0))
check('the queued purge starts once the first settles', calls.filter((call) => call.dryRun !== true).length === 2)
check('both purges target their own session', calls.filter((call) => call.dryRun !== true).map((call) => call.sessionId).join(',') === 'A,B')
check('each queued request uses only the token from its own preview', liveCalls().every(call =>
  Object.keys(call).sort().join(',') === 'confirmation,sessionId' && call.confirmation === expected.get(call.sessionId)))

// --- outcomes reach the Toast seat -------------------------------------------

held.shift()()
await new Promise((resolve) => setTimeout(resolve, 0))
check('a clean purge raises no Toast', render(toastSlot.component, toastProps) === null)

answer = async (body) => body.dryRun ? preview(body.sessionId) : ({ status: 409, data: { ok: false, reason: 'list-failed', message: 'disk unreadable' } })
menu.resolve({ sessionId: 'C' })[0].run()
tree = await settlePreview()
find(tree, 'Button', 'Delete permanently').props.onClick()
await new Promise((resolve) => setTimeout(resolve, 0))
const failure = render(toastSlot.component, toastProps)
check('a refused purge raises a Toast', failure !== null && failure.type === 'Toast')
check('an unknown failure uses a local message rather than raw diagnostics', failure.props.text === t('dialog.failed'))

// A target that vanished between the dry run and the confirm is a success, not
// a failure: someone else already removed it.
answer = async (body) =>
  body.dryRun === true
    ? preview(body.sessionId)
    : { status: 409, data: { ok: false, reason: 'not-found' } }
toastProps.notice.dismiss()
menu.resolve({ sessionId: 'Gone' })[0].run()
tree = await settlePreview()
find(tree, 'Button', 'Delete permanently').props.onClick()
await new Promise((resolve) => setTimeout(resolve, 0))
check('an already-gone session raises no Toast', render(toastSlot.component, toastProps) === null)

toastProps.notice.dismiss()
check('dismissing clears the Toast', render(toastSlot.component, toastProps) === null)

answer = async (body) =>
  body.dryRun === true
    ? preview(body.sessionId, 3)
    // A leftover target was NOT removed: the Host reports it in `leftover` only.
    : { status: 200, data: { ok: true, removed: [], leftover: [body.sessionId] } }
localStorage.setItem('dsh.conversation.D', '{"draft":"kept"}')
menu.resolve({ sessionId: 'D' })[0].run()
tree = await settlePreview()
find(tree, 'Button', 'Delete permanently').props.onClick()
await new Promise((resolve) => setTimeout(resolve, 0))
const leftover = render(toastSlot.component, toastProps)
check('a purge that left files behind reports pending, not success', leftover !== null && leftover.props.text === t('dialog.leftover')
  && leftover.props.text.includes('pending deletion'))
check('the Toast holds long enough to read', leftover.props.holdMs === 6000)
check('a leftover target keeps its per-session browser state', localStorage.getItem('dsh.conversation.D') !== null)

// --- per-session browser state ------------------------------------------------
// The purge clears exactly the two keys DSH files under a session id, and only
// for ids the Host confirmed removed.

localStorage.setItem('dsh.conversation.H', '{"draft":"half-typed"}')
localStorage.setItem('dsh.composer-draft-attachments-unloaded.H', '1')
// A draft of ANOTHER session that happens to quote this id must survive.
localStorage.setItem('dsh.conversation.other', '{"draft":"look at H please"}')
// A key that is not a per-session one must survive whatever it contains.
localStorage.setItem('notes', 'H')
answer = async (body) =>
  body.dryRun === true
    ? preview(body.sessionId)
    : { status: 200, data: { ok: true, removed: [body.sessionId], leftover: [] } }
menu.resolve({ sessionId: 'H' })[0].run()
tree = await settlePreview()
find(tree, 'Button', 'Delete permanently').props.onClick()
await new Promise((resolve) => setTimeout(resolve, 0))
check('the removed session loses its own draft', localStorage.getItem('dsh.conversation.H') === null)
check('the removed session loses its unload mark', localStorage.getItem('dsh.composer-draft-attachments-unloaded.H') === null)
check('another session quoting the id keeps its draft', localStorage.getItem('dsh.conversation.other') === '{"draft":"look at H please"}')
check('a non-session key is never inspected', localStorage.getItem('notes') === 'H')

// --- the subagent count reaches the dialog -----------------------------------

answer = async (body) =>
  body.dryRun === true
    ? preview(body.sessionId, 3)
    : { status: 200, data: { ok: true, removed: [body.sessionId], leftover: [] } }
menu.resolve({ sessionId: 'E' })[0].run()
tree = render(dialogSlot.component, dialogProps)
// The dry run is a round trip: the first paint can only say "checking".
check('the dialog reports progress before the dry run answers', tree.props.description === 'Checking for branched sessions…')
await new Promise((resolve) => setTimeout(resolve, 0))
tree = render(dialogSlot.component, dialogProps)
check('the dialog reports the branched session count it will remove',
  String(tree.props.description).includes('3 sessions branched from it'))

// A late or cached callback cannot turn an old preview into approval for a new opening.
const previous = action(tree)
const beforeSwitch = liveCalls().length
open('E')
previous.props.onClick()
check('reopening even the same id invalidates its previous button', liveCalls().length === beforeSwitch && dialogProps.store.get()?.sessionId === 'E')
let releaseOld
answer = (body) => body.sessionId === 'E' ? new Promise(resolve => { releaseOld = resolve }) : preview(body.sessionId, 1)
check('the reopened target has no inherited preview', action(dialog()).props.disabled)
open('F')
tree = await settlePreview()
releaseOld(preview('E', 17))
await tick()
tree = dialog()
check('switching targets discards the late response', tree.props.description === t('dialog.bodyTree', { n: 1 }))
const cancelled = action(tree)
find(tree, 'Button', t('dialog.cancel')).props.onClick()
cancelled.props.onClick()
check('a cancelled preview sends nothing', dialogProps.store.get() === null && liveCalls().length === beforeSwitch)

for (const lang of ['en', 'zh']) {
  locale = lang
  const count = liveCalls().length
  for (const [label, reply] of [
    ['missing token', { ok: true, dryRun: true, subagents: 1 }],
    ['invalid count', { ok: true, dryRun: true, confirmation: 'abc' }],
    ['not a preview', { ok: true, subagents: 0, confirmation: 'abc' }],
    ['refused preview', { ok: false, reason: 'forbidden' }],
  ]) {
    answer = () => ({ status: reply.ok ? 200 : 403, data: reply })
    open('Invalid')
    tree = await settlePreview()
    const expectedText = t(reply.ok ? 'dialog.previewInvalid' : 'dialog.forbidden')
    check(`${lang} ${label}: fail closed with a status`, action(tree).props.disabled && tree.props.description === expectedText)
    action(tree).props.onClick()
  }
  check(`${lang} unsuccessful previews never submit`, liveCalls().length === count)
  for (const reason of ['invalid-confirmation', 'changed-tree']) {
    answer = body => body.dryRun ? preview(body.sessionId, 3) : { status: 409, data: { ok: false, reason } }
    localStorage.setItem('dsh.conversation.Invalid', 'keep')
    open('Invalid')
    tree = await settlePreview()
    check(`${lang} untitled target uses its own id`, tree.props.title === (lang === 'zh'
      ? '永久删除“Invalid”？' : 'Permanently delete “Invalid”?'))
    check(`${lang} current branch count`, tree.props.description === (lang === 'zh'
      ? '会话和它下面的 3 个分支会话（子代理与侧边对话）都会被删除，此操作不可撤销。'
      : 'This removes the conversation and the 3 sessions branched from it (subagents and side conversations). It cannot be undone.'))
    action(tree).props.onClick()
    await tick()
    check(`${lang} ${reason}: request a new preview without exposing a reason code`, toastProps.notice.get()?.text === (lang === 'zh'
      ? '原来的删除预览已失效。请重新打开“删除会话”，核对当前分支。'
      : 'The deletion preview is no longer valid. Open Delete session again to review the current branches.'))
    check(`${lang} ${reason}: draft retained`, localStorage.getItem('dsh.conversation.Invalid') === 'keep')
  }

  const expectedHints = [
    ['unsupported-storage', 'dialog.unsupported', /local session store/, /本地会话库/],
    ['busy', 'dialog.busy', /Wait for current operations/, /等待当前操作/],
    ['forbidden', 'dialog.forbidden', /authorized DSH window/, /获授权的 DSH 窗口/],
    ['subagent-owned', 'dialog.owned', /parent session/, /不能单独删除/],
    ['unsafe-inventory', 'dialog.unsafe', /Check the session logs/, /先检查会话日志/],
    ['invalid-leftovers', 'dialog.unsafe', /pending deletions/, /待删除记录/],
    ['invalid-tree', 'dialog.unsafe', /Check the session logs/, /先检查会话日志/],
  ]
  for (const [reason, key, english, chinese] of expectedHints) {
    const denied = { status: 409, data: { ok: false, reason, message: 'internal details' } }
    answer = () => denied
    open('Rejected')
    tree = await settlePreview()
    const hint = t(key)
    check(`${lang} ${reason}: disabled preview gives specific next step`, action(tree).props.disabled && tree.props.description === hint
      && (lang === 'en' ? english : chinese).test(hint))

    answer = body => body.dryRun ? preview(body.sessionId) : denied
    open('Rejected')
    tree = await settlePreview()
    action(tree).props.onClick()
    await tick()
    check(`${lang} ${reason}: same instruction on refused confirmation`, toastProps.notice.get()?.text === hint)
  }

  answer = () => ({ status: 401, data: {} })
  open('NoAccess')
  tree = await settlePreview()
  check(`${lang} 401 without JSON reason identifies the permission issue`, action(tree).props.disabled && tree.props.description === t('dialog.forbidden'))
  answer = () => ({ status: 409, data: { ok: false, reason: 'not-found' } })
  open('Vanished')
  tree = await settlePreview()
  check(`${lang} a missing target at preview asks to refresh`, action(tree).props.disabled && tree.props.description === t('dialog.missing'))

  for (const response of [
    () => ({ status: 500, data: { ok: false, reason: 'new-reason', message: 'internal details' } }),
    () => { throw Error('network details') },
  ]) {
    answer = response
    open('Unknown')
    tree = await settlePreview()
    check(`${lang} unknown preview result does not claim a deletion`, action(tree).props.disabled && tree.props.description === t('dialog.previewInvalid'))
    answer = body => body.dryRun ? preview(body.sessionId) : response()
    open('Unknown')
    tree = await settlePreview()
    action(tree).props.onClick()
    await tick()
    check(`${lang} unknown commit result names neither raw error nor success`, toastProps.notice.get()?.text === t('dialog.failed')
      && (lang === 'en' ? /Check the session list/ : /请先查看会话列表/).test(toastProps.notice.get()?.text))
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
