import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Empty, Modal, Select, Spin, Tooltip } from 'antd'
import { FileSearchOutlined } from '@ant-design/icons'
import { api } from '../api'
import type { HtmlFile } from '../backend/types'
import { useStore } from '../store'

const CURRENT_CHAPTER = '__current_chapter__'

export function HtmlViewer() {
  const activeId = useStore((s) => s.activeChapterId)
  const activeChapter = useStore((s) => s.chapters.find((c) => c.id === s.activeChapterId))
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<HtmlFile[]>([])
  const [selected, setSelected] = useState<string>()
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const options = useMemo(
    () => [
      ...(activeId && api.renderChapterHtml
        ? [{ value: CURRENT_CHAPTER, label: `当前文档 · ${activeChapter?.title ?? '自动生成'}` }]
        : []),
      ...files.map((f) => ({ value: f.path, label: f.path })),
    ],
    [activeChapter?.title, activeId, files],
  )

  useEffect(() => {
    if (!open || !api.listHtmlFiles) return
    let alive = true
    setLoading(true)
    setError(null)
    api.listHtmlFiles()
      .then((next) => {
        if (!alive) return
        setFiles(next)
        setSelected((cur) => {
          if (cur === CURRENT_CHAPTER && activeId && api.renderChapterHtml) return cur
          if (cur && next.some((f) => f.path === cur)) return cur
          return activeId && api.renderChapterHtml ? CURRENT_CHAPTER : next[0]?.path
        })
      })
      .catch((e) => {
        if (alive) setError((e as Error).message || 'HTML 列表读取失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [activeId, open])

  useEffect(() => {
    if (!open || !selected) {
      setContent('')
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    const request = selected === CURRENT_CHAPTER
      ? activeId && api.renderChapterHtml
        ? api.renderChapterHtml(activeId)
        : Promise.reject(new Error('当前没有可生成的文档'))
      : api.readHtmlFile
        ? api.readHtmlFile(selected)
        : Promise.reject(new Error('HTML 读取不可用'))
    request
      .then((res) => {
        if (alive) setContent(res.content)
      })
      .catch((e) => {
        if (alive) setError((e as Error).message || 'HTML 读取失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [activeId, open, selected])

  if (!api.listHtmlFiles || !api.readHtmlFile || !api.renderChapterHtml) return null

  return (
    <>
      <Tooltip title="查看 HTML">
        <Button icon={<FileSearchOutlined />} onClick={() => setOpen(true)} aria-label="查看 HTML" />
      </Tooltip>
      <Modal
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        width="min(1120px, 96vw)"
        title="HTML 阅读"
        destroyOnHidden
      >
        <div className="html-viewer">
          <div className="html-viewer-toolbar">
            <Select
              showSearch
              allowClear={false}
              value={selected}
              options={options}
              onChange={setSelected}
              placeholder="选择 HTML 来源"
              popupMatchSelectWidth={false}
              style={{ minWidth: 260, flex: 1 }}
            />
          </div>
          {error ? <Alert className="html-viewer-error" type="error" showIcon message={error} /> : null}
          {loading ? (
            <div className="html-viewer-state"><Spin /></div>
          ) : !selected ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前没有可生成或查看的 HTML" />
          ) : (
            <iframe
              className="html-viewer-frame"
              srcDoc={content}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              title={selected === CURRENT_CHAPTER ? `当前文档 HTML：${activeChapter?.title ?? ''}` : `HTML 查看：${selected}`}
            />
          )}
        </div>
      </Modal>
    </>
  )
}
