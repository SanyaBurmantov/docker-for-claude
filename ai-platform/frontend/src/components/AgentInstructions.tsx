import { useEffect, useState } from 'react'
import Modal from './Modal'
import { useToast } from './Toast'
import { useLanguage } from '../i18n'
import { fetchAgentInstructions, saveAgentInstructions } from '../services/api'

/** Кнопка в навбаре и окно «Общие положения» — правила для всех агентов во всех проектах. */
export default function AgentInstructions() {
  const [open, setOpen] = useState(false)
  const { t } = useLanguage()

  return (
    <>
      <button className="nav-link" onClick={() => setOpen(true)} title={t('rules.title')}>
        📜
      </button>
      {open && (
        <Modal title={t('rules.title')} onClose={() => setOpen(false)} wide>
          <AgentInstructionsForm onSaved={() => setOpen(false)} />
        </Modal>
      )}
    </>
  )
}

function AgentInstructionsForm({ onSaved }: { onSaved: () => void }) {
  const { t } = useLanguage()
  const toast = useToast()
  const [content, setContent] = useState<string | null>(null)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    fetchAgentInstructions()
      .then(setContent)
      .catch((e) => setLoadError(e instanceof Error ? e.message : t('common.unknownError')))
  }, [t])

  async function save() {
    if (content === null) return
    setSaving(true)
    try {
      await saveAgentInstructions(content)
      toast('success', t('rules.saved'))
      onSaved()
    } catch (e) {
      toast('error', t('files.saveFailed', { error: e instanceof Error ? e.message : t('common.unknownError') }))
    } finally {
      setSaving(false)
    }
  }

  if (loadError) return <p className="error">{loadError}</p>
  if (content === null) return <p>{t('rules.loading')}</p>

  return (
    <div className="modal-wide-body">
      <p className="agent-rules-hint">{t('rules.hint')}</p>
      <textarea
        className="task-textarea agent-rules-text"
        value={content}
        onChange={(e) => setContent(e.target.value)}
        spellCheck={false}
      />
      <div className="modal-actions">
        <button className="btn btn-primary btn-sm" onClick={save} disabled={saving}>
          {saving ? t('files.saving') : t('common.save')}
        </button>
      </div>
    </div>
  )
}
