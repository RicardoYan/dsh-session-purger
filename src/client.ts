/**
 * dsh-session-purger — browser half.
 *
 * Two seats work together, mirroring how DSH's own archive action is built:
 *
 * - a `contextMenus` entry in the session menu, ordered INSIDE the archive
 *   group so it renders below it. The menu renders ordinary entries, then the
 *   `sidebar.workspaces.session.menu.item` slot rows, then the `afterContent`
 *   entries (archive). A slot row can therefore never sit below archive, which
 *   is why this one is a menu-registry entry with `afterContent: true` instead;
 * - a `shell.overlay` dialog that owns the confirmation. Clicking the entry
 *   only records the target session and opens it; confirming closes the dialog
 *   at once and hands the purge to a one-at-a-time queue;
 * - a `shell.overlay` Toast that reports what the closed dialog can no longer
 *   say: a refused purge, or one that left files behind.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ClientBundleRegistration } from '@deepseek-ai/dsh-client-modules/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ComposedProps } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

const NS = 'dsh-session-purger'
const ENDPOINT = '/api/dsh-session-purger/purge'

/** The locale dictionary keys this bundle owns. */
type DictKey =
  | 'menu.delete'
  | 'dialog.title'
  | 'dialog.body'
  | 'dialog.bodyTree'
  | 'dialog.checking'
  | 'dialog.previewInvalid'
  | 'dialog.previewChanged'
  | 'dialog.unsupported'
  | 'dialog.forbidden'
  | 'dialog.busy'
  | 'dialog.owned'
  | 'dialog.unsafe'
  | 'dialog.missing'
  | 'dialog.cancel'
  | 'dialog.action'
  | 'dialog.leftover'
  | 'dialog.failed'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Session-menu and confirm-dialog copy for this plugin. */
    'dsh-session-purger': DictKey
  }
}

declare global {
  interface Window {
    /**
     * Installed by DSH before any plugin bundle runs (the loader boots first).
     * Declared required so the call below stays a plain `load`: a missing loader
     * is a broken page, and failing loudly beats a silently inert plugin.
     */
    __ModuleLoader__: { load(registration: ClientBundleRegistration): void }
  }
}

const en: Record<DictKey, string> = {
  'menu.delete': 'Delete session',
  'dialog.title': 'Permanently delete “{name}”?',
  'dialog.body': 'This removes the conversation and its stored log. It cannot be undone.',
  'dialog.bodyTree': 'This removes the conversation and the {n} sessions branched from it (subagents and side conversations). It cannot be undone.',
  'dialog.checking': 'Checking for branched sessions…',
  'dialog.previewInvalid': 'Could not verify which sessions to delete. Close this dialog and try again.',
  'dialog.previewChanged': 'The deletion preview is no longer valid. Open Delete session again to review the current branches.',
  'dialog.unsupported': 'Deletion is unavailable for this storage setup. Check that the profile uses the default local session store.',
  'dialog.forbidden': 'This connection cannot delete sessions. Open the session in an authorized DSH window.',
  'dialog.busy': 'The host is busy. Wait for current operations to finish, then open Delete session again.',
  'dialog.owned': 'This subagent still belongs to a parent session. To delete the whole branch, review the deletion from its parent.',
  'dialog.unsafe': 'DSH could not verify the session data. Check the session logs and pending deletions before trying again.',
  'dialog.missing': 'This session is no longer available. Refresh the session list.',
  'dialog.cancel': 'Cancel',
  'dialog.action': 'Delete permanently',
  'dialog.leftover': 'Some sessions are still pending deletion. DSH will retry on the next start.',
  'dialog.failed': 'The deletion result could not be confirmed. Check the session list before trying again.',
}
const zh: Record<DictKey, string> = {
  'menu.delete': '删除会话',
  'dialog.title': '永久删除“{name}”？',
  'dialog.body': '会话和它的日志都会被删除，此操作不可撤销。',
  'dialog.bodyTree': '会话和它下面的 {n} 个分支会话（子代理与侧边对话）都会被删除，此操作不可撤销。',
  'dialog.checking': '正在检查分支会话…',
  'dialog.previewInvalid': '无法核实要删除的会话。请关闭弹窗后重试。',
  'dialog.previewChanged': '原来的删除预览已失效。请重新打开“删除会话”，核对当前分支。',
  'dialog.unsupported': '当前存储配置不支持删除。请确认使用的是默认的本地会话库。',
  'dialog.forbidden': '当前连接没有删除权限。请在获授权的 DSH 窗口中打开会话。',
  'dialog.busy': '宿主正忙。请等待当前操作结束，再重新打开“删除会话”。',
  'dialog.owned': '这个子代理仍有父会话，不能单独删除。如要删除整条分支，请从父会话核对删除范围。',
  'dialog.unsafe': '无法核实会话数据。请先检查会话日志和待删除记录，再决定是否重试。',
  'dialog.missing': '这个会话已不存在。请刷新会话列表。',
  'dialog.cancel': '取消',
  'dialog.action': '永久删除',
  'dialog.leftover': '部分会话尚未删完，DSH 下次启动时会重试。',
  'dialog.failed': '无法确认删除结果。请先查看会话列表，再决定是否重试。',
}

// DSH 0.2.2 ships eight UI languages. `ctx.locale.register` takes a dictionary
// per locale id, so the remaining six are plain objects here; a language DSH
// gains later simply falls back to the built-in English dictionary.
const de: Record<DictKey, string> = {
  'menu.delete': 'Sitzung löschen',
  'dialog.title': '„{name}“ endgültig löschen?',
  'dialog.body': 'Der Verlauf und sein Protokoll werden entfernt. Das lässt sich nicht rückgängig machen.',
  'dialog.bodyTree':
    'Der Verlauf und die {n} davon abzweigenden Sitzungen (Subagenten und Seitengespräche) werden entfernt. Das lässt sich nicht rückgängig machen.',
  'dialog.checking': 'Abzweigende Sitzungen werden geprüft…',
  'dialog.previewInvalid': 'Die zu löschenden Sitzungen konnten nicht überprüft werden. Schließe diesen Dialog und versuche es erneut.',
  'dialog.previewChanged': 'Die Löschvorschau ist nicht mehr gültig. Öffne „Sitzung löschen“ erneut, um die aktuellen Abzweigungen zu prüfen.',
  'dialog.unsupported': 'Diese Speicherkonfiguration unterstützt das Löschen nicht. Prüfe, ob das Profil den lokalen Standard-Sitzungsspeicher verwendet.',
  'dialog.forbidden': 'Diese Verbindung darf keine Sitzungen löschen. Öffne die Sitzung in einem autorisierten DSH-Fenster.',
  'dialog.busy': 'Der Host ist beschäftigt. Warte, bis laufende Vorgänge beendet sind, und öffne „Sitzung löschen“ erneut.',
  'dialog.owned': 'Dieser Unteragent gehört noch zu einer übergeordneten Sitzung. Prüfe dort den Löschumfang, wenn du den ganzen Zweig löschen möchtest.',
  'dialog.unsafe': 'DSH konnte die Sitzungsdaten nicht prüfen. Prüfe vor einem weiteren Versuch die Sitzungsprotokolle und ausstehenden Löschungen.',
  'dialog.missing': 'Diese Sitzung ist nicht mehr verfügbar. Aktualisiere die Sitzungsliste.',
  'dialog.cancel': 'Abbrechen',
  'dialog.action': 'Endgültig löschen',
  'dialog.leftover': 'Einige Sitzungen warten noch auf die Löschung. DSH versucht es beim nächsten Start erneut.',
  'dialog.failed': 'Das Ergebnis konnte nicht bestätigt werden. Prüfe vor einem weiteren Versuch die Sitzungsliste.',
}
const es: Record<DictKey, string> = {
  'menu.delete': 'Eliminar sesión',
  'dialog.title': '¿Eliminar «{name}» de forma permanente?',
  'dialog.body': 'Se eliminarán la conversación y su registro. Esta acción no se puede deshacer.',
  'dialog.bodyTree':
    'Se eliminarán la conversación y las {n} sesiones derivadas de ella (subagentes y conversaciones laterales). Esta acción no se puede deshacer.',
  'dialog.checking': 'Comprobando sesiones derivadas…',
  'dialog.previewInvalid': 'No se pudo verificar qué sesiones eliminar. Cierra este diálogo e inténtalo de nuevo.',
  'dialog.previewChanged': 'La vista previa ya no es válida. Vuelve a abrir «Eliminar sesión» para revisar las ramas actuales.',
  'dialog.unsupported': 'Esta configuración de almacenamiento no permite eliminar sesiones. Comprueba que el perfil use el almacén local predeterminado.',
  'dialog.forbidden': 'Esta conexión no tiene permiso para eliminar sesiones. Abre la sesión en una ventana autorizada de DSH.',
  'dialog.busy': 'El servidor está ocupado. Espera a que terminen las operaciones actuales y vuelve a abrir «Eliminar sesión».',
  'dialog.owned': 'Este subagente aún tiene una sesión principal. Si quieres eliminar toda la rama, revisa la eliminación desde esa sesión.',
  'dialog.unsafe': 'DSH no pudo verificar los datos de la sesión. Revisa los registros y las eliminaciones pendientes antes de volver a intentarlo.',
  'dialog.missing': 'Esta sesión ya no está disponible. Actualiza la lista de sesiones.',
  'dialog.cancel': 'Cancelar',
  'dialog.action': 'Eliminar permanentemente',
  'dialog.leftover': 'Quedan sesiones pendientes de eliminación. DSH volverá a intentarlo en el próximo inicio.',
  'dialog.failed': 'No se pudo confirmar el resultado. Revisa la lista de sesiones antes de volver a intentarlo.',
}
const fr: Record<DictKey, string> = {
  'menu.delete': 'Supprimer la session',
  'dialog.title': 'Supprimer définitivement « {name} » ?',
  'dialog.body': 'La conversation et son journal seront supprimés. Cette action est irréversible.',
  'dialog.bodyTree':
    'La conversation et les {n} sessions qui en dérivent (sous-agents et conversations latérales) seront supprimées. Cette action est irréversible.',
  'dialog.checking': 'Recherche des sessions dérivées…',
  'dialog.previewInvalid': 'Impossible de vérifier les sessions à supprimer. Fermez cette boîte de dialogue et réessayez.',
  'dialog.previewChanged': 'L’aperçu de suppression n’est plus valide. Rouvrez « Supprimer la session » pour vérifier les branches actuelles.',
  'dialog.unsupported': 'Cette configuration du stockage ne permet pas la suppression. Vérifiez que le profil utilise le stockage local par défaut.',
  'dialog.forbidden': 'Cette connexion ne peut pas supprimer de sessions. Ouvrez la session dans une fenêtre DSH autorisée.',
  'dialog.busy': 'L’hôte est occupé. Attendez la fin des opérations en cours, puis rouvrez « Supprimer la session ».',
  'dialog.owned': 'Ce sous-agent appartient toujours à une session parente. Pour supprimer toute la branche, vérifiez la suppression depuis cette session.',
  'dialog.unsafe': 'DSH n’a pas pu vérifier les données de session. Examinez les journaux et les suppressions en attente avant de réessayer.',
  'dialog.missing': 'Cette session n’est plus disponible. Actualisez la liste des sessions.',
  'dialog.cancel': 'Annuler',
  'dialog.action': 'Supprimer définitivement',
  'dialog.leftover': 'Certaines sessions restent à supprimer. DSH réessaiera au prochain démarrage.',
  'dialog.failed': 'Le résultat de la suppression n’a pas pu être confirmé. Vérifiez la liste des sessions avant de réessayer.',
}
const ja: Record<DictKey, string> = {
  'menu.delete': 'セッションを削除',
  'dialog.title': '「{name}」を完全に削除しますか？',
  'dialog.body': '会話とそのログが削除されます。この操作は取り消せません。',
  'dialog.bodyTree': '会話と、そこから分岐した {n} 個のセッション（サブエージェントとサイド会話）が削除されます。この操作は取り消せません。',
  'dialog.checking': '分岐セッションを確認しています…',
  'dialog.previewInvalid': '削除対象のセッションを確認できませんでした。この画面を閉じてやり直してください。',
  'dialog.previewChanged': '削除のプレビューが無効になりました。「セッションを削除」を開き直して、現在の分岐を確認してください。',
  'dialog.unsupported': '現在の保存設定では削除できません。既定のローカルセッションストアを使用しているか確認してください。',
  'dialog.forbidden': 'この接続には削除権限がありません。許可された DSH ウィンドウでセッションを開いてください。',
  'dialog.busy': 'ホストは処理中です。現在の処理が終わってから「セッションを削除」を開き直してください。',
  'dialog.owned': 'このサブエージェントには親セッションがあるため、単独では削除できません。分岐全体を削除する場合は、親セッションから対象を確認してください。',
  'dialog.unsafe': 'セッションデータを検証できませんでした。再試行する前にセッションのログと削除待ちの記録を確認してください。',
  'dialog.missing': 'このセッションはすでにありません。セッション一覧を更新してください。',
  'dialog.cancel': 'キャンセル',
  'dialog.action': '完全に削除',
  'dialog.leftover': '一部のセッションはまだ削除されていません。DSH の次回起動時に再試行します。',
  'dialog.failed': '削除結果を確認できませんでした。再試行する前にセッション一覧を確認してください。',
}
const pt: Record<DictKey, string> = {
  'menu.delete': 'Excluir sessão',
  'dialog.title': 'Excluir «{name}» permanentemente?',
  'dialog.body': 'A conversa e o registro serão removidos. Esta ação não pode ser desfeita.',
  'dialog.bodyTree':
    'A conversa e as {n} sessões dela derivadas (subagentes e conversas laterais) serão removidas. Esta ação não pode ser desfeita.',
  'dialog.checking': 'Verificando sessões derivadas…',
  'dialog.previewInvalid': 'Não foi possível verificar quais sessões excluir. Feche esta janela e tente novamente.',
  'dialog.previewChanged': 'A prévia da exclusão não é mais válida. Abra «Excluir sessão» novamente para verificar as ramificações atuais.',
  'dialog.unsupported': 'Esta configuração de armazenamento não permite exclusões. Verifique se o perfil usa o armazenamento local padrão de sessões.',
  'dialog.forbidden': 'Esta conexão não tem permissão para excluir sessões. Abra a sessão em uma janela autorizada do DSH.',
  'dialog.busy': 'O host está ocupado. Aguarde o término das operações atuais e abra «Excluir sessão» novamente.',
  'dialog.owned': 'Este subagente ainda pertence a uma sessão principal. Para excluir toda a ramificação, confira a exclusão a partir dessa sessão.',
  'dialog.unsafe': 'O DSH não pôde verificar os dados da sessão. Confira os registros e as exclusões pendentes antes de tentar novamente.',
  'dialog.missing': 'Esta sessão não está mais disponível. Atualize a lista de sessões.',
  'dialog.cancel': 'Cancelar',
  'dialog.action': 'Excluir permanentemente',
  'dialog.leftover': 'Algumas sessões ainda aguardam exclusão. O DSH tentará novamente na próxima inicialização.',
  'dialog.failed': 'Não foi possível confirmar o resultado da exclusão. Confira a lista de sessões antes de tentar novamente.',
}
const ru: Record<DictKey, string> = {
  'menu.delete': 'Удалить сеанс',
  'dialog.title': 'Удалить сеанс «{name}» безвозвратно?',
  'dialog.body': 'Разговор и его журнал будут удалены. Это действие нельзя отменить.',
  'dialog.bodyTree':
    'Разговор и {n} ответвлённых от него сеансов (субагенты и боковые беседы) будут удалены. Это действие нельзя отменить.',
  'dialog.checking': 'Проверяем ответвлённые сеансы…',
  'dialog.previewInvalid': 'Не удалось проверить, какие сеансы будут удалены. Закройте это окно и повторите попытку.',
  'dialog.previewChanged': 'Предпросмотр удаления больше не действителен. Снова выберите «Удалить сеанс» и проверьте текущие ответвления.',
  'dialog.unsupported': 'Эта конфигурация хранилища не поддерживает удаление. Убедитесь, что профиль использует стандартное локальное хранилище сеансов.',
  'dialog.forbidden': 'Это подключение не позволяет удалять сеансы. Откройте сеанс в авторизованном окне DSH.',
  'dialog.busy': 'Сервер занят. Дождитесь окончания текущих операций и снова выберите «Удалить сеанс».',
  'dialog.owned': 'У этого субагента ещё есть родительский сеанс. Чтобы удалить всю ветвь, проверьте состав удаления в родительском сеансе.',
  'dialog.unsafe': 'Не удалось проверить данные сеанса. Перед новой попыткой проверьте журналы сеансов и ожидающие удаления записи.',
  'dialog.missing': 'Этот сеанс больше недоступен. Обновите список сеансов.',
  'dialog.cancel': 'Отмена',
  'dialog.action': 'Удалить безвозвратно',
  'dialog.leftover': 'Некоторые сеансы ещё ожидают удаления. DSH повторит попытку при следующем запуске.',
  'dialog.failed': 'Результат удаления не подтверждён. Перед новой попыткой проверьте список сеансов.',
}

type PurgeBody = { sessionId: string; dryRun: true } | { sessionId: string; confirmation: string }

/** The slice of the Host's answer this row reads. */
interface PurgeAnswer {
  ok?: boolean
  dryRun?: boolean
  confirmation?: string
  reason?: string
  subagents?: number
  removed?: string[]
  leftover?: string[]
}

function failureKey(reason: string | undefined, status: number, preview: boolean): DictKey {
  if (status === 401 || status === 403) return 'dialog.forbidden'
  switch (reason) {
    case 'forbidden': return 'dialog.forbidden'
    case 'busy': return 'dialog.busy'
    case 'unsupported-storage': return 'dialog.unsupported'
    case 'subagent-owned': return 'dialog.owned'
    case 'invalid-tree': case 'invalid-leftovers': case 'unsafe-inventory': return 'dialog.unsafe'
    case 'not-found': return 'dialog.missing'
    case 'changed-tree': case 'invalid-confirmation': case 'invalid-id': return 'dialog.previewChanged'
    default: return preview ? 'dialog.previewInvalid' : 'dialog.failed'
  }
}

window.__ModuleLoader__.load({
  id: NS,
  factory: (require) => {
    const React = require('react') as typeof import('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives') as typeof Primitives
    const { useEffect, useState } = React
    const h = React.createElement

    async function purge(body: PurgeBody): Promise<{ ok: boolean; data: PurgeAnswer; status: number }> {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-session-purger': '1' },
        body: JSON.stringify(body),
      })
      const data = (await response.json().catch(() => ({}))) as PurgeAnswer
      return { ok: response.ok && data.ok === true, data, status: response.status }
    }

    /**
     * Browser keys DSH stores per session. Enumerated by name rather than
     * matched by substring: a substring scan would also drop another session's
     * draft that merely quotes this id, and that loss is not recoverable.
     */
    const SESSION_KEYS = ['dsh.conversation', 'dsh.composer-draft-attachments-unloaded'] as const

    /** Drop this browser's own per-session state for ids the Host confirmed removed. */
    function forgetSessionState(ids: readonly string[]): void {
      try {
        for (const id of ids) for (const key of SESSION_KEYS) localStorage.removeItem(`${key}.${id}`)
      } catch {
        /* storage unavailable */
      }
    }

    /** Which session the open dialog is for, or `null` when nothing is pending. */
    type Pending = { sessionId: string; displayTitle: string } | null

    /**
     * The dialog's own progress, separate from the pending target so it resets
     * per opening. Confirming closes the dialog and hands the work to the
     * queue, so there is no in-dialog "deleting" stage.
     */
    type Preview = { target: NonNullable<Pending> } & (
      | { ready: true; count: number; confirmation: string }
      | { ready: false; message: DictKey }
    )

    /**
     * The pending target is shared by the menu entry (which only sets it) and
     * the overlay dialog (which reads it). A plain snapshot store keeps the two
     * seats in sync without either owning React state the other cannot see.
     */
    interface PendingStore {
      get(): Pending
      set(next: Pending): void
      subscribe(listener: () => void): () => void
    }

    function createPendingStore(): PendingStore {
      let value: Pending = null
      const listeners = new Set<() => void>()
      return {
        get: () => value,
        set(next) {
          value = next
          listeners.forEach((listener) => listener())
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    /**
     * A purge still in flight. The store runs one request at a time: the Host's
     * leftovers file is a read-modify-write, so two overlapping purges that
     * both leave files behind can lose one of the two entries.
     */
    interface TaskQueue {
      push(task: () => Promise<void>): void
    }

    function createTaskQueue(): TaskQueue {
      const pending: Array<() => Promise<void>> = []
      let running = false
      const pump = async (): Promise<void> => {
        if (running) return
        running = true
        try {
          for (let task = pending.shift(); task !== undefined; task = pending.shift()) {
            try {
              await task()
            } catch {
              /* one failed purge must not stall the ones queued behind it */
            }
          }
        } finally {
          running = false
        }
      }
      return {
        push(task) {
          pending.push(task)
          void pump()
        },
      }
    }

    /** One transient notice for the Toast seat: a new `seq` remounts it. */
    type Notice = { text: string; seq: number } | null

    interface NoticeStore {
      get(): Notice
      show(text: string): void
      dismiss(): void
      subscribe(listener: () => void): () => void
    }

    function createNoticeStore(): NoticeStore {
      let value: Notice = null
      let seq = 0
      const listeners = new Set<() => void>()
      const publish = (next: Notice): void => {
        value = next
        listeners.forEach((listener) => listener())
      }
      return {
        get: () => value,
        show: (text) => publish({ text, seq: (seq += 1) }),
        dismiss: () => publish(null),
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    /**
     * The dialog's props: the overlay slot's owner share, the injected business
     * face, and this bundle's locale seat.
     *
     * `EntryKey` stays `string` for the same reason the menu slot did: a
     * non-string key domain degrades `ComposedProps` to `any` and every prop
     * check in this file would silently pass.
     */
    type DialogProps = ComposedProps<
      'shell.overlay',
      string,
      never,
      undefined,
      {
        sessions: { refresh?: () => void } | undefined
        store: PendingStore
        queue: TaskQueue
        notice: NoticeStore
      },
      never,
      typeof NS
    >

    function DeleteSessionDialog({ sessions, store, queue, notice, t }: DialogProps) {
      const { Modal, Button } = primitives
      const target = React.useSyncExternalStore(store.subscribe, store.get, store.get)
      const [result, setResult] = useState<Preview | null>(null)
      // Compare the opening itself, not the id: reopening the same row needs a fresh preview.
      const preview = result?.target === target ? result : null

      // A new target starts a fresh check; closing resets so a reopen re-checks.
      useEffect(() => {
        if (target === null) {
          setResult(null)
          return undefined
        }
        let live = true
        void (async () => {
          try {
            const { ok, data, status } = await purge({ sessionId: target.sessionId, dryRun: true })
            if (!live) return
            const { subagents: count, confirmation } = data
            if (!ok || data.dryRun !== true || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0
              || typeof confirmation !== 'string' || !confirmation.trim()) {
              setResult({ target, ready: false, message: ok ? 'dialog.previewInvalid' : failureKey(data.reason, status, true) })
              return
            }
            setResult({ target, ready: true, count, confirmation })
          } catch {
            if (live) setResult({ target, ready: false, message: 'dialog.previewInvalid' })
          }
        })()
        return () => {
          live = false
        }
      }, [target])

      if (target === null) return null

      const close = (): void => {
        if (store.get() === target) store.set(null)
      }

      // Close first; the queue reports the outcome through the Toast seat.
      const confirm = (): void => {
        if (!preview?.ready || store.get() !== target) return
        const sessionId = target.sessionId
        store.set(null)
        queue.push(async () => {
          try {
            const { ok, data, status } = await purge({ sessionId, confirmation: preview.confirmation })
            if (!ok && data.reason !== 'not-found') {
              notice.show(t(failureKey(data.reason, status, false)))
              return
            }
            // Only the Host-confirmed removals: a leftover target still exists
            // and keeps its draft.
            forgetSessionState(data.removed ?? [])
            try {
              sessions?.refresh?.()
            } catch {
              /* the next list pull converges */
            }
            if ((data.leftover ?? []).length > 0) notice.show(t('dialog.leftover'))
          } catch {
            notice.show(t('dialog.failed'))
          }
        })
      }

      const body =
        preview === null ? t('dialog.checking')
          : !preview.ready ? t(preview.message)
            : preview.count > 0 ? t('dialog.bodyTree', { n: preview.count }) : t('dialog.body')

      return h(Modal, {
        open: true,
        onClose: close,
        closeLabel: t('dialog.cancel'),
        title: t('dialog.title', { name: target.displayTitle || target.sessionId }),
        description: body,
        footer: h(
          React.Fragment,
          null,
          h(Button, { variant: 'outline', onClick: close, children: t('dialog.cancel') }),
          h(Button, {
            variant: 'outline',
            disabled: !preview?.ready,
            onClick: confirm,
            children: t('dialog.action'),
          }),
        ),
      })
    }

    /**
     * The Toast seat: a failed purge, or one that left files behind, is
     * reported here after the dialog has already closed. The copy arrives
     * already translated, so this seat owns no locale namespace.
     */
    type ToastProps = ComposedProps<
      'shell.overlay',
      string,
      never,
      undefined,
      { notice: NoticeStore }
    >

    function PurgeToast({ notice }: ToastProps) {
      const { Toast } = primitives
      const current = React.useSyncExternalStore(notice.subscribe, notice.get, notice.get)
      if (current === null) return null
      return h(Toast, {
        key: current.seq,
        text: current.text,
        icon: h(primitives.IconWarningOutlineRegular, null),
        // Failures name what broke, so they get longer than the default hold.
        holdMs: 6000,
        onDone: notice.dismiss,
      })
    }

    /**
     * One session-menu contribution as the `contextMenus` service takes it.
     *
     * Declared here rather than imported: `@deepseek-ai/dsh-client-ui-context-menu`
     * is not a dependency of this package (the service is looked up through the
     * client context), so there is no declaration file to import from. The shape
     * mirrors what `dsh-client-ui-workspace` passes for its own archive row.
     */
    interface SessionMenuEntry {
      id: string
      label: string
      icon?: { key: string }
      danger?: boolean
      afterContent?: boolean
      commandId?: string
      disabled?: boolean
      run: () => void
    }

    interface ContextMenusService {
      register(input: {
        id: string
        target: 'session'
        order: number
        observe?: (target: { sessionId: string }) => unknown[]
        resolve: (target: { sessionId: string; displayTitle?: string }) => SessionMenuEntry[]
      }): () => void
    }

    return {
      name: 'dsh-session-purger-ui',
      inject: ['slots', 'locale'],
      apply(ctx: Context) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en, de, es, fr, ja, pt, ru }), 'dsh-session-purger: dictionaries')
        const store = createPendingStore()
        const queue = createTaskQueue()
        const notice = createNoticeStore()
        const sessions = ctx.get('sessions') as { refresh?: () => void } | undefined

        // The menu entry only records the target. `afterContent` puts it in the
        // menu's footer list beside archive, which is the only way to render
        // below that row: ordinary slot rows always sit above `afterContent`.
        ctx.inject(['contextMenus'], (c) => {
          const menus = c.contextMenus as unknown as ContextMenusService
          if (menus === undefined || typeof menus.register !== 'function') {
            ctx.logger?.warn?.(`${NS}: ctx.contextMenus missing; delete row not added to the session menu`)
            return
          }
          menus.register({
            id: 'dsh-session-purger.delete',
            target: 'session',
            // Archive is 600; 601 sorts directly beneath it.
            order: 601,
            resolve: (target) => [
              {
                id: 'delete',
                label: String(ctx.locale.bind(NS)('menu.delete')),
                icon: { key: 'workspace.delete' },
                danger: true,
                // `afterContent` belongs on the ACTION, not on `register`: the
                // registry keeps only id/target/order/observe/resolve and the
                // menu splits actions into body vs footer by this flag. Archive
                // sets it too, which is why it always renders last.
                afterContent: true,
                run: () => {
                  store.set({ sessionId: target.sessionId, displayTitle: target.displayTitle ?? '' })
                },
              },
            ],
          })
        })

        ctx.slots.inject('shell.overlay', function* () {
          yield ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'dsh-session-purger.confirm',
              locale: NS,
              inject: () => ({ sessions, store, queue, notice }),
            },
            DeleteSessionDialog,
          )
          yield ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'dsh-session-purger.notice',
              inject: () => ({ notice }),
            },
            PurgeToast,
          )
        })
      },
    }
  },
})
