import './style.css'
import {
    createSurface, Palette, MiniviewPlugin, ControlsPlugin,
    EVENT_CANVAS_CLICK, EVENT_NODE_UPDATED, EVENT_NODE_ADDED, EVENT_NODE_REMOVED,
    EVENT_EDGE_ADDED, EVENT_EDGE_REMOVED, EVENT_DATA_LOAD_END,
    CONNECTOR_TYPE_QUADRATIC_BEZIER, type BrowserUIModel, type Node
} from '@visuallyjs/browser-ui'
import { catalog, groups, nodeData } from './catalog'
import { Pipeline, type NodeResult } from './pipeline'
import { graphLinks, canConnect, extractPorts } from './connections'
import { createView, modelEvents } from './view'
import { createInspector } from './inspector'
import { readImageFromFile, imageURLToImage, setCanvasImageFromImage, imageToBlob, imageWidth, imageHeight, isProcessingImage, type ProcessingImage } from './processing'

const canvas = document.querySelector<HTMLDivElement>('#canvas')!
const palette = document.querySelector<HTMLDivElement>('#palette')!
const status = document.querySelector<HTMLDivElement>('#status')!
let model: BrowserUIModel

const surface = createSurface(canvas, {
    zoomToFit: true,
    activeFiltering: true,
    magnetizer: { afterDrag: true },
    consumeRightClick: false,
    dragOptions: { cssFilter: 'button,a,input,select' },
    edges: { connector: CONNECTOR_TYPE_QUADRATIC_BEZIER },
    view: createView(() => model),
    events: { [EVENT_CANVAS_CLICK]: () => model.clearSelection() },
    modelEvents: modelEvents(upload),
    plugins: [
        { type: MiniviewPlugin.type, options: { container: document.querySelector('#miniview')!, typeFunction: (n: Node) => n.type.split('.')[0] } },
        { type: ControlsPlugin.type, options: { container: document.querySelector('#controls')! } }
    ]
}, {
    portExtractor: extractPorts,
    beforeConnect: (source, target) => canConnect(model, source, target)
})
model = surface.model
createInspector(surface, document.querySelector('#inspector')!)

for (const group of groups) {
    const section = document.createElement('section')
    section.className = `palette-section ${group}`
    const heading = document.createElement('h2')
    heading.textContent = group
    section.append(heading)
    for (const op of Object.values(catalog).filter(op => op.id.startsWith(`${group}.`))) {
        const item = document.createElement('div')
        item.dataset.vjsType = op.id
        item.className = 'palette-item'
        item.textContent = op.name
        section.append(item)
    }
    palette.append(section)
}
new Palette(surface, {
    source: palette,
    selectAfterAdd: true,
    dataGenerator: el => nodeData(el.getAttribute('data-vjs-type')!)
})

const processor = new Pipeline()
const downloads = new Map<string, { image: ProcessingImage; url: string }>()
let revision = 0, running = false
function schedule() {
    revision++
    if (!running) void process()
}
async function process() {
    running = true
    try {
        let current: number
        do {
            current = revision
            const nodes = model.getNodes().map(n => ({ id: n.id, type: n.type, data: { ...n.data } }))
            const results = await processor.evaluate(nodes, graphLinks(model))
            if (current !== revision) continue
            let errors = 0
            for (const node of model.getNodes()) {
                const result = results.get(node.id)!
                await paint(node, result)
                if (result.error) errors++
            }
            for (const [id, entry] of downloads) if (!model.getNode(id)) {
                URL.revokeObjectURL(entry.url)
                downloads.delete(id)
            }
            status.textContent = errors ? `${errors} node${errors === 1 ? '' : 's'} need attention. Select a node to check its settings.` : ''
        } while (current !== revision)
    } catch (e) {
        showError(e)
    } finally {
        running = false
    }
}

async function paint(node: Node, result: NodeResult) {
    const el = surface.getRenderedElement(node) as HTMLElement
    if (!el) return
    const error = el.querySelector<HTMLElement>('.node-error')!
    error.textContent = result.error ?? ''
    el.classList.toggle('has-error', !!result.error)
    const preview = el.querySelector<HTMLCanvasElement>('canvas')
    if (preview) {
        const image = result.outputs.image as ProcessingImage | undefined
        const ctx = preview.getContext('2d')!
        ctx.clearRect(0, 0, preview.width, preview.height)
        if (image) setCanvasImageFromImage(preview, preview.width, preview.height, image)
        else {
            ctx.fillStyle = '#6a7580'
            ctx.font = '13px sans-serif'
            ctx.textAlign = 'center'
            ctx.fillText(node.type === 'basic.source' ? 'Upload or drop an image' : 'Connect an image input', 100, 80)
        }
        el.querySelector('.dimensions')!.textContent = image ? `${imageWidth(image)}×${imageHeight(image)}` : ''
        const download = el.querySelector<HTMLAnchorElement>('.download-image')
        if (download) {
            download.setAttribute('aria-disabled', String(!image))
            const cached = downloads.get(node.id)
            if (cached && cached.image !== image) {
                URL.revokeObjectURL(cached.url)
                downloads.delete(node.id)
            }
            if (image) {
                let entry = downloads.get(node.id)
                if (!entry) {
                    entry = { image, url: URL.createObjectURL(await imageToBlob(image)) }
                    downloads.set(node.id, entry)
                }
                download.href = entry.url
                download.download = `${node.data.label || 'image'}.png`
            } else download.removeAttribute('href')
        }
    } else {
        const summary = el.querySelector<HTMLElement>('.value-preview')!
        summary.textContent = Object.entries(result.outputs).filter(([, v]) => v != null && !isProcessingImage(v))
            .map(([k, v]) => `${k}: ${v}`).join(' · ')
    }
}

for (const event of [EVENT_NODE_ADDED, EVENT_NODE_REMOVED, EVENT_EDGE_ADDED, EVENT_EDGE_REMOVED, EVENT_DATA_LOAD_END]) model.bind(event, schedule)
model.bind(EVENT_NODE_UPDATED, (p: { updates: Record<string, unknown> }) => {
    if (Object.keys(p.updates).some(k => !['left', 'top', 'nodeWidth', 'nodeHeight'].includes(k))) schedule()
})

function showError(e: unknown) {
    status.textContent = e instanceof Error ? e.message : 'Could not process the image.'
}
async function setImage(id: string, image: HTMLImageElement) {
    const node = model.getNode(id)
    if (node) model.updateNode(node, { image, url: undefined })
}
function upload(id: string) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.addEventListener('change', () => {
        const file = input.files?.[0]
        if (file) readImageFromFile(file).then(image => setImage(id, image)).catch(showError)
    })
    input.click()
}

// Native image drops coexist with VisuallyJs's palette and edge dragging.
canvas.addEventListener('dragover', e => {
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    canvas.classList.add('image-drop-active')
})
canvas.addEventListener('dragleave', e => {
    if (!canvas.contains(e.relatedTarget as globalThis.Node | null)) canvas.classList.remove('image-drop-active')
})
canvas.addEventListener('drop', async e => {
    e.preventDefault()
    canvas.classList.remove('image-drop-active')
    const dt = e.dataTransfer
    if (!dt) return
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-node-type="basic.source"]')
    const position = surface.mapEventLocation(e)
    const urls = dt.getData('text/uri-list').split(/\r?\n/).filter(s => s && !s.startsWith('#'))
    const url = urls[0] || dt.getData('text/plain')
    const files = [...dt.files].filter(f => f.type.startsWith('image/'))
    if (!files.length && !url) { showError(new Error('Drop an image file or image URL.')); return }
    try {
        const images = files.length ? await Promise.all(files.map(readImageFromFile)) : [await imageURLToImage(url)]
        images.forEach((image, idx) => {
            if (target && idx === 0) void setImage(target.dataset.nodeId!, image)
            else {
                const n = model.addNode({ ...nodeData('basic.source'), image, left: position.x + idx * 40, top: position.y + idx * 40 })
                model.setSelection(n)
            }
        })
    } catch (error) { showError(error) }
})

async function start() {
    const response = await fetch(`${import.meta.env.BASE_URL}dataset.json`)
    if (!response.ok) throw new Error('Could not load the example pipeline.')
    const data = await response.json()
    data.nodes = await Promise.all(data.nodes.map(async (n: Record<string, any>) => {
        const prepared = { ...nodeData(n.type), ...n }
        if (n.url) prepared.image = await imageURLToImage(`${import.meta.env.BASE_URL}${n.url.replace(/^\//, '')}`)
        delete prepared.url
        return prepared
    }))
    model.load({ data })
}
start().catch(showError)
