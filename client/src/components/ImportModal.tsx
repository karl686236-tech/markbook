import { useState } from 'react'
import { App, Button, Collapse, Input, Modal, Progress, Space, Spin, Tag, Tree, Typography } from 'antd'
import { FolderOpenOutlined, FileAddOutlined, FolderAddOutlined, FileTextOutlined, InboxOutlined } from '@ant-design/icons'
import type { TreeDataNode } from 'antd'
import { useStore } from '../store'
import { api } from '../api'

const { Text } = Typography

const FORMATS = ['.md','.txt','.docx','.doc','.pdf','.epub','.html','.htm','.rtf','.odt']
const EXT_ICONS: Record<string, string> = { '.md':'📝','.txt':'📄','.docx':'📘','.doc':'📘','.pdf':'📕','.epub':'📗','.html':'🌐','.htm':'🌐','.rtf':'📃','.odt':'📙' }

interface PendingFile { name: string; relativePath: string; content: string; status: 'pending' | 'importing' | 'ok' | 'fail'; error?: string }

export function ImportModal({ open, onClose, pending, onAddFiles }: {
  open: boolean; onClose: () => void
  pending: PendingFile[]
  onAddFiles: (files: PendingFile[]) => void
}) {
  const t = useStore((s) => s.t)
  const { message } = App.useApp()
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })

  // 服务端浏览
  const [treeData, setTreeData] = useState<TreeDataNode[]>([])
  const [browseLoading, setBrowseLoading] = useState(false)
  const [serverPath, setServerPath] = useState('')
  const [selectedDir, setSelectedDir] = useState<string | null>(null)

  const loadDir = async (dir: string) => {
    setBrowseLoading(true)
    try {
      const res = await api.browse(dir)
      setTreeData((prev) => {
        const nodes: TreeDataNode[] = [
          ...res.dirs.map((d: string) => ({ key: dir + '/' + d, title: d, icon: <FolderOpenOutlined />, isLeaf: false })),
          ...(res.files ?? []).map((f: string) => ({ key: dir + '/' + f, title: f, icon: <FileTextOutlined />, isLeaf: true, selectable: FORMATS.some((ext: string) => f.toLowerCase().endsWith(ext)) })),
        ]
        const update = (list: TreeDataNode[]): TreeDataNode[] => list.map((n) => (n.key === dir ? { ...n, children: nodes } : n.children ? { ...n, children: update(n.children) } : n))
        return update(prev)
      })
    } catch { /* ignore */ } finally { setBrowseLoading(false) }
  }

  // Lazy-init tree
  const [treeInited, setTreeInited] = useState(false)
  if (open && api.mode === 'server' && !treeInited) {
    setTreeInited(true)
    api.browse('').then((res: any) => {
      setTreeData([
        ...res.dirs.map((d: string) => ({ key: res.path + '/' + d, title: d, icon: <FolderOpenOutlined />, isLeaf: false })),
        ...(res.files ?? []).map((f: string) => ({ key: res.path + '/' + f, title: f, icon: <FileTextOutlined />, isLeaf: true, selectable: FORMATS.some((ext) => f.toLowerCase().endsWith(ext)) })),
      ])
    }).catch(() => {})
  }

  const onTreeSelect = (keys: React.Key[], info: any) => {
    const k = keys[0] as string
    setSelectedDir(info.node.isLeaf ? null : k === selectedDir ? null : k)
    setServerPath(k)
  }

  // 处理拖拽
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    const newFiles: PendingFile[] = []
    for (let i = 0; i < e.dataTransfer.files.length; i++) {
      const f = e.dataTransfer.files[i]
      if (FORMATS.some((ext) => f.name.toLowerCase().endsWith(ext))) {
        newFiles.push({ name: f.name, relativePath: '', content: await f.text(), status: 'pending' })
      }
    }
    onAddFiles(newFiles)
  }

  const doImport = async () => {
    if (api.mode === 'server' && serverPath && pending.length === 0) {
      setBusy(true)
      try {
        if (selectedDir) {
          const res = await api.importFolder({ sourcePath: selectedDir })
          message.success(fmt(t.importBatchDoneSkip, { imported: String(res.imported), skipped: String(res.skipped) }))
        } else {
          const res = await api.importFile({ sourcePath: serverPath })
          message.success(fmt(t.importSuccess, { name: res.name ?? '' }))
        }
        onClose(); setServerPath(''); setSelectedDir(null)
      } catch (e: any) { message.error(e?.body?.message ?? t.importFailedImport) }
      finally { setBusy(false) }
      return
    }

    if (pending.length === 0 || busy) return
    setBusy(true); setProgress({ done: 0, total: pending.length })
    try {
      const res = await api.importBatch({ files: pending.map((f) => ({ name: f.name, content: f.content, relativePath: f.relativePath })) })
      setProgress({ done: res.imported, total: pending.length })
      message.success(res.skipped > 0
        ? fmt(t.importBatchDoneSkip, { imported: String(res.imported), skipped: String(res.skipped) })
        : fmt(t.importBatchDone, { imported: String(res.imported) }))
      onClose()
    } catch (e: any) {
      message.error(e?.body?.message ?? t.importFailedImport)
    } finally { setBusy(false) }
  }

  const n = pending.length

  return (
    <Modal
      title={t.importFile}
      open={open}
      onCancel={onClose}
      onOk={doImport}
      confirmLoading={busy}
      okText={t.importOk}
      cancelText={t.cancel}
      okButtonProps={{ disabled: busy || (n === 0 && !serverPath) }}
      width={560}
      destroyOnHidden
    >
      <div style={{ marginBottom: 12 }}>
        <Text type="secondary">{t.importFileDesc}</Text>
        <div style={{ marginTop: 6 }}>{FORMATS.map((ext) => <Tag key={ext} style={{ marginBottom: 4 }}>{EXT_ICONS[ext] ?? '📎'} {ext}</Tag>)}</div>
      </div>

      {/* 拖拽区 */}
      <div
        onDrop={handleDrop}
        onDragOver={(e) => e.preventDefault()}
        style={{ border: '1px dashed #d9d9d9', borderRadius: 6, textAlign: 'center', padding: 16, background: '#fafafa', marginBottom: 12 }}
      >
        <InboxOutlined style={{ fontSize: 22, color: '#bbb' }} />
        <Text type="secondary" style={{ marginLeft: 8 }}>{t.importDropHint}</Text>
      </div>

      {/* 待导入列表 */}
      {n > 0 && (
        <div style={{ maxHeight: 220, overflow: 'auto', marginBottom: 12 }}>
          {busy && progress.total > 0 && <Progress percent={Math.round(progress.done / progress.total * 100)} size="small" style={{ marginBottom: 8 }} />}
          {pending.map((f, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', padding: '4px 0', borderBottom: '1px solid #f0f0f0' }}>
              <span style={{ marginRight: 8 }}>{f.status === 'ok' ? '✅' : f.status === 'importing' ? '⏳' : f.status === 'fail' ? '❌' : EXT_ICONS['.' + f.name.split('.').pop()?.toLowerCase()] ?? '📎'}</span>
              <Text style={{ flex: 1 }}>{f.relativePath ? f.relativePath + '/' + f.name : f.name}</Text>
            </div>
          ))}
        </div>
      )}

      {/* 服务端浏览（折叠） */}
      {api.mode === 'server' && n === 0 ? (
        <Collapse ghost items={[{
          key: 'server', label: <Text type="secondary">{t.importFolderTitle}</Text>, children: (
            <Spin spinning={browseLoading}>
              <Tree.DirectoryTree loadData={(n) => new Promise<void>((r) => { loadDir(n.key as string); r() })}
                treeData={treeData} selectedKeys={serverPath ? [serverPath] : []} onSelect={onTreeSelect}
                style={{ maxHeight: 200, overflow: 'auto', marginBottom: 8 }} />
              <Input placeholder={t.importServerPlaceholder} value={serverPath}
                onChange={(e) => { setServerPath(e.target.value); setSelectedDir(null) }} onPressEnter={doImport} />
            </Spin>
          ),
        }]} />
      ) : null}
    </Modal>
  )
}

function fmt(tpl: string, values: Record<string, string>): string { return tpl.replace(/{(\w+)}/g, (_, k) => values[k] ?? '') }
