import { autocompletion, type CompletionContext } from '@codemirror/autocomplete'
import { cpp } from '@codemirror/lang-cpp'
import { go } from '@codemirror/lang-go'
import { java } from '@codemirror/lang-java'
import { javascript } from '@codemirror/lang-javascript'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { useEffect, useRef } from 'react'
import type { Awareness } from 'y-protocols/awareness'
import { yCollab } from 'y-codemirror.next'
import * as Y from 'yjs'
import { api } from './api.js'

function languageOf(filePath: string) {
  if (filePath.endsWith('.py')) return python()
  if (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) return javascript({ typescript: true })
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) return javascript()
  if (filePath.endsWith('.java')) return java()
  if (filePath.endsWith('.cpp') || filePath.endsWith('.cc') || filePath.endsWith('.cxx') || filePath.endsWith('.h')) return cpp()
  if (filePath.endsWith('.go')) return go()
  if (filePath.endsWith('.md')) return markdown()
  return []
}

export function CollabEditor({
  doc,
  awareness,
  projectId,
  fileId,
  filePath,
  canEdit,
  dark,
  onRun,
}: {
  doc: Y.Doc
  awareness: Awareness
  projectId: string
  fileId: string
  filePath: string
  canEdit: boolean
  dark: boolean
  onRun: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const runRef = useRef(onRun)
  runRef.current = onRun

  useEffect(() => {
    const parent = host.current
    if (!parent) return
    const ytext = doc.getText('c:' + fileId)
    const undo = new Y.UndoManager(ytext)
    awareness.setLocalStateField('file', fileId)
    const theme = EditorView.theme({
      '&': { height: '100%', background: 'transparent', color: 'inherit', fontSize: '14px' },
      '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.55' },
      '.cm-gutters': { background: 'transparent', border: 'none', color: 'var(--muted)' },
      '.cm-activeLine': { background: 'var(--line-hl)' },
      '.cm-content': { padding: '12px 0' },
      '&.cm-focused': { outline: 'none' },
    }, { dark })
    const completion = autocompletion({
      override: [
        async (context: CompletionContext) => {
          const word = context.matchBefore(/[\w.]*/)
          if (!word || (word.from === word.to && !context.explicit)) return null
          const before = context.state.doc.sliceString(Math.max(0, context.pos - 2000), context.pos)
          try {
            const res = await api<{ completion: string }>(`/api/projects/${projectId}/ai/complete`, { body: { fileId, before } })
            if (!res.completion) return null
            return {
              from: word.from,
              options: [{ label: word.text + res.completion, apply: word.text + res.completion, type: 'text' }],
            }
          } catch {
            return null
          }
        },
      ],
    })
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: ytext.toString(),
        extensions: [
          basicSetup,
          languageOf(filePath),
          theme,
          EditorView.editable.of(canEdit),
          EditorState.readOnly.of(!canEdit),
          yCollab(ytext, awareness, { undoManager: undo }),
          canEdit ? completion : [],
          keymap.of([{ key: 'Mod-Enter', run: () => { runRef.current(); return true } }]),
          EditorView.contentAttributes.of({ 'aria-label': `Editor for ${filePath}` }),
        ],
      }),
    })
    return () => {
      view.destroy()
      undo.destroy()
    }
  }, [doc, awareness, projectId, fileId, filePath, canEdit, dark])

  return <div className="editor-host" ref={host} />
}

export function editorCursor() {
  const el = document.querySelector('.editor-host .cm-editor')
  if (!el) return 0
  try {
    return EditorView.findFromDOM(el as HTMLElement).state.selection.main.head
  } catch {
    return 0
  }
}
