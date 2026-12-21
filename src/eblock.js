import JSZip from 'jszip'
import eblockCSS from './eblock.css?inline'

;(function () {
  const LOG = '[EB Downloader]'

  /* ── Selectors ─────────────────────────────────────────
   * eBlock uses CSS modules, so every class carries a build hash
   * (photoContainer_add9193) that changes on redeploy.  Anchor on data-testid
   * first, then alt text / URL shapes, then class *prefixes*
   * ([class*="isDamagePhoto"]) — never a full hashed class name.  If the
   * button stops appearing, check the console for "[EB Downloader]" warnings.
   */
  const SELECTORS = {
    // Gallery slide-out: a header (title + close button) above a scrolling inner
    slideInner: '[data-testid="slide-out-inner"]',
    slideTitle: '[data-testid="slide-title"]',
    closeBtn: '[data-testid="slideOut-close-button"]',
    photos: '[data-testid="photos"]',
    photoButton: 'button[data-testid^="photo-"]',
    photoItem: 'li',
    // Every <img> is alt="Damaged item: N", damage or not, so use these instead
    damagePhoto: '[class*="isDamagePhoto"]',
    damageLocation: '[class*="location_"]',
    damageType: '[class*="type_"]', // empty in every photo seen so far
    // Vehicle detail page (behind the gallery)
    vinBarcode: 'img[alt="vin barcode" i], img[src*="/barcode/"]',
    vinNumber: '[class*="vinNumber_"]',
    vinLabel: 'p, span, dt, th, label',
    // The feature list carries year / make / model as separate fields, each in
    // its own edit button — the complete name, where the heading can be short
    featureButton: field => `[data-testid="${field}-edit-button"]`,
    featureValue: '[class*="featureValue_"]',
    vehicleTitle: 'h1, h2, h3, h4',
  }
  const GALLERY_TITLE_RE = /photos/i
  const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/
  const VIN_TEXT_RE = /\b(?=[A-HJ-NPR-Z0-9]*\d)(?=[A-HJ-NPR-Z0-9]*[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}\b/
  const VIN_BARCODE_RE = /\/([A-HJ-NPR-Z0-9]{17})\.(?:png|svg|gif|jpe?g)\b/i
  const VEHICLE_TITLE_RE = /^(19|20)\d{2}\s+[a-z]/i
  const NAME_FIELDS = ['year', 'make', 'model']
  // Thumbnails are resized renditions (…/w_800,h_600,c_f,v1/<id>/images/X.jpg).
  // Dropping the options before v1/ serves the original upload (1441×1080);
  // asking for a bigger w_/h_ just upscales.
  const TRANSFORM_RE = /^(https?:\/\/[^/]+\/)[^/]*,(v\d+\/)/
  const DOWNLOAD_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`

  // el('div', { className: 'x', onclick }, ...children) — props are assigned
  // straight onto the element
  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props)
    node.append(...children)
    return node
  }

  function readText(root, selector) {
    const node = root.querySelector(selector)
    return node ? node.textContent.replace(/\s+/g, ' ').trim() : ''
  }

  // Our overlays are absolutely positioned inside the slide-out
  function ensurePositioned(node) {
    if (getComputedStyle(node).position === 'static') node.style.position = 'relative'
  }

  /* Locate the gallery slide-out → { container, inner, closeBtn }, where
   * closeBtn may be null.  Primary: the photo list's slide-out (the inner's
   * parent also holds the header).  Fallback: a slide-out titled "Photos"
   * whose next section holds photo buttons, in case the list's testid changes.
   */
  function findGallery() {
    for (const photos of document.querySelectorAll(SELECTORS.photos)) {
      const inner = photos.closest(SELECTORS.slideInner)
      const container = inner && inner.parentElement
      if (container) return { container, inner, closeBtn: container.querySelector(SELECTORS.closeBtn) }
    }
    for (const title of document.querySelectorAll(SELECTORS.slideTitle)) {
      const header = title.parentElement
      const inner = header && header.nextElementSibling
      if (inner && GALLERY_TITLE_RE.test(title.textContent) && inner.querySelector(SELECTORS.photoButton)) {
        return { container: header.parentElement, inner, closeBtn: header.querySelector(SELECTORS.closeBtn) }
      }
    }
    return null
  }

  /* ── Vehicle title + VIN for the ZIP name ────────────────
   * Both live on the vehicle detail page, not the gallery.  Cache them per
   * path whenever they render so they survive the detail page unmounting once
   * the gallery opens; a different VIN on the same path (e.g. a list/detail
   * split view) replaces the cache, so it can't go stale.
   */
  let cachedVehicle = null // { path, vin, name }

  function readVinFromPage() {
    for (const img of document.querySelectorAll(SELECTORS.vinBarcode)) {
      const m = (img.getAttribute('src') || '').match(VIN_BARCODE_RE)
      if (m) return { vin: m[1].toUpperCase(), el: img }
    }
    for (const node of document.querySelectorAll(SELECTORS.vinNumber)) {
      const vin = node.textContent.replace(/\s+/g, '').toUpperCase()
      if (VIN_RE.test(vin)) return { vin, el: node }
    }
    return null
  }

  // Last resort, only at download time since it walks many elements: a "VIN"
  // label with the number beside it, whatever the classes are
  function readVinByLabel(gallery) {
    for (const label of document.querySelectorAll(SELECTORS.vinLabel)) {
      if (label.childElementCount || label.textContent.trim().toUpperCase() !== 'VIN') continue
      const parent = label.parentElement
      if (!parent || gallery.container.contains(parent)) continue
      const m = parent.textContent.toUpperCase().replace(/^\s*VIN/, '').match(VIN_TEXT_RE)
      if (m) return { vin: m[0], el: parent }
    }
    return null
  }

  // Preferred source for the name: the detail page's feature list, which spells
  // out year, make and model as separate fields
  function readFeatureName() {
    const parts = []
    for (const field of NAME_FIELDS) {
      const button = document.querySelector(SELECTORS.featureButton(field))
      const value = button && readText(button, SELECTORS.featureValue)
      if (!value || value === '-') return null
      parts.push(value)
    }
    return parts.join(' ')
  }

  // Fallback: the "<year> <make>…" heading closest to the VIN in the DOM —
  // the one sharing its deepest ancestor — which keeps us in this vehicle's
  // detail panel rather than another vehicle's card.  Shared ancestors all
  // sit on the VIN's ancestor chain, so "deeper" is just "contained by".
  function readVehicleName(vinEl) {
    const fromFeatures = readFeatureName()
    if (fromFeatures) return fromFeatures
    let best = null
    for (const heading of document.querySelectorAll(SELECTORS.vehicleTitle)) {
      const text = heading.textContent.replace(/\s+/g, ' ').trim()
      if (text.length > 100 || !VEHICLE_TITLE_RE.test(text)) continue
      let shared = heading
      while (shared && !shared.contains(vinEl)) shared = shared.parentElement
      if (shared && (!best || (shared !== best.shared && best.shared.contains(shared)))) best = { text, shared }
    }
    return best && best.text
  }

  function captureVehicle() {
    const found = readVinFromPage()
    if (!found) return
    const same = cachedVehicle && cachedVehicle.path === location.pathname && cachedVehicle.vin === found.vin
    if (same && cachedVehicle.name) return
    // The title may render after the VIN — keep retrying until it shows up
    const name = readVehicleName(found.el)
    if (same && !name) return
    cachedVehicle = { path: location.pathname, vin: found.vin, name }
    console.log(LOG, `Captured VIN ${found.vin}${name ? ` (${name})` : ''}`)
  }

  function findVehicle(gallery) {
    const live = readVinFromPage() || readVinByLabel(gallery)
    const cached = cachedVehicle && cachedVehicle.path === location.pathname ? cachedVehicle : null
    if (live) {
      const name = readVehicleName(live.el) || (cached && cached.vin === live.vin ? cached.name : null)
      return { vin: live.vin, name }
    }
    if (cached) return cached
    console.warn(LOG, 'VIN not found — open the vehicle detail page before the gallery; ZIP name will omit it')
    return { vin: null, name: null }
  }

  /* ── Parse gallery photos into regular / damage ──────────
   * One flat <ul>, damage photos first.  The thumbnail URL is the media id.
   */
  function parseGalleryData(inner) {
    const regular = []
    const damage = []
    const mediaUrls = {}

    for (const btn of inner.querySelectorAll(SELECTORS.photoButton)) {
      const img = btn.querySelector('img[src]')
      const thumbUrl = img && (img.currentSrc || img.src)
      if (!thumbUrl || mediaUrls[thumbUrl]) continue

      const item = btn.closest(SELECTORS.photoItem) || btn.parentElement
      const location = readText(item, SELECTORS.damageLocation)
      const damageType = readText(item, SELECTORS.damageType)
      const isDamage = location || item.matches(SELECTORS.damagePhoto) || item.querySelector(SELECTORS.damagePhoto)

      mediaUrls[thumbUrl] = { url: thumbUrl.replace(TRANSFORM_RE, '$1$2'), thumbUrl, location, damageType }
      ;(isDamage ? damage : regular).push(thumbUrl)
    }

    // Panel order is ZIP order: regular → damage
    const categories = [
      { type: 'regular', label: `Regular photos (${regular.length})`, ids: regular },
      { type: 'damage', label: `Damage photos (${damage.length})`, ids: damage },
    ]
    return { categories, mediaUrls }
  }

  /* ── Hover preview ──────────────────────────────────────
   * Hovering a panel thumbnail shows a bigger view.  The thumbnails are the
   * gallery's 800×600 renditions shown at ~130px, so the same (already
   * cached) URL is plenty.  The pop-up lives on <body> — the slide-out may
   * clip or transform its children — beside the slide-out on whichever side
   * has more room, level with the photo; with no room on either side it
   * floats over the slide-out.  It ignores the pointer, so clicks still reach
   * the thumbnail underneath.
   */
  const PREVIEW = { maxWidth: 640, minWidth: 240, gap: 12, margin: 8, caption: 32 }
  let preview = null // { root, img, caption }, created on first hover

  function showPreview(item, slideOut) {
    if (!preview) {
      preview = { img: el('img', { className: 'eb-dl-preview-img', alt: '' }), caption: el('div', { className: 'eb-dl-preview-caption' }) }
      preview.root = el('div', { className: 'eb-dl-preview' }, preview.img, preview.caption)
    }
    const thumb = item.querySelector('.eb-dl-thumb')
    if (preview.img.src !== thumb.src) preview.img.src = thumb.src
    preview.caption.textContent = item.dataset.caption

    const { maxWidth, minWidth, gap, margin, caption } = PREVIEW
    const vw = document.documentElement.clientWidth
    const vh = document.documentElement.clientHeight
    const box = slideOut.getBoundingClientRect()
    const photo = item.getBoundingClientRect()
    const maxFit = (vh - 2 * margin - caption) * 4 / 3 // keeps the 4:3 image on screen
    const spaceLeft = box.left - gap - margin
    const spaceRight = vw - box.right - gap - margin

    let width = Math.min(maxWidth, maxFit, Math.max(spaceLeft, spaceRight))
    let left
    if (width >= minWidth) {
      left = spaceLeft >= spaceRight ? box.left - gap - width : box.right + gap
    } else {
      width = Math.min(maxWidth, maxFit, vw - 2 * margin)
      left = (vw - width) / 2
    }
    const height = width * 3 / 4 + caption
    const top = Math.max(margin, Math.min(photo.top + photo.height / 2 - height / 2, vh - height - margin))

    Object.assign(preview.root.style, { left: `${left}px`, top: `${top}px`, width: `${width}px` })
    if (!preview.root.isConnected) document.body.append(preview.root)
  }

  function hidePreview() {
    preview?.root.remove()
  }

  function removePanel() {
    document.querySelector('.eb-dl-panel')?.remove()
    hidePreview()
  }

  /* ── Selection panel ────────────────────────────────────── */
  function buildSelectionPanel(gallery, categories, mediaUrls) {
    removePanel()

    const sections = categories.filter(cat => cat.ids.length).map(cat => {
      const selectAll = el('input', { type: 'checkbox', checked: true, className: 'eb-dl-select-all' })
      // Each checkbox carries its media id as value and its category as name.
      // Damage photos keep their location so they're easy to tell apart.
      const grid = el('div', { className: 'eb-dl-grid' }, ...cat.ids.map((id, i) => {
        const { thumbUrl, location } = mediaUrls[id]
        const num = location ? `${i + 1} · ${location}` : `${i + 1}`
        const item = el('label', { className: 'eb-dl-item' },
          el('input', { type: 'checkbox', checked: true, value: id, name: cat.type }),
          el('img', { className: 'eb-dl-thumb', src: thumbUrl, alt: '', loading: 'lazy' }),
          el('span', { className: 'eb-dl-num', title: location, textContent: num }))
        item.dataset.caption = `${cat.type === 'damage' ? 'Damage' : 'Regular'} ${num}`
        return item
      }))

      const boxes = () => [...grid.querySelectorAll('input')]
      selectAll.onchange = () => boxes().forEach(cb => { cb.checked = selectAll.checked })
      grid.onchange = () => {
        selectAll.checked = boxes().every(cb => cb.checked)
        selectAll.indeterminate = !selectAll.checked && boxes().some(cb => cb.checked)
      }

      return el('div', { className: 'eb-dl-section' },
        el('label', { className: 'eb-dl-section-header' }, selectAll, el('span', { textContent: cat.label })),
        grid)
    })

    const panel = el('div', { className: 'eb-dl-panel' })
    panel.append(
      el('div', { className: 'eb-dl-panel-header' },
        el('span', { textContent: 'Select photos to download' }),
        el('button', { type: 'button', className: 'eb-dl-panel-close', textContent: '✕', onclick: removePanel })),
      el('div', { className: 'eb-dl-panel-body', onscroll: hidePreview }, ...sections),
      el('div', { className: 'eb-dl-panel-footer' },
        el('button', { type: 'button', className: 'eb-dl-download-btn', textContent: 'Download Selected', onclick: () => {
          const dlBtn = panel.querySelector('.eb-dl-download-btn')
          const picks = [...panel.querySelectorAll('.eb-dl-grid input:checked')].map(cb => ({ id: cb.value, type: cb.name }))
          downloadSelected(gallery, picks, mediaUrls, text => {
            dlBtn.disabled = text !== null
            dlBtn.textContent = text ?? 'Download Selected'
          })
        } })))

    // Hover preview: track which thumbnail the pointer is over
    let hovered = null
    panel.onmouseover = e => {
      const item = e.target.closest('.eb-dl-item')
      if (item === hovered) return
      hovered = item
      if (item) showPreview(item, gallery.container)
      else hidePreview()
    }
    panel.onmouseleave = () => {
      hovered = null
      hidePreview()
    }

    // Overlay the photo list, not the header.  The inner scrolls, so host the
    // panel in its parent and match the inner's box, or it would scroll away
    // with the thumbnails.  Staying inside the slide-out's DOM means clicks on
    // the panel don't count as "outside" the slide-out.
    const { container, inner } = gallery
    ensurePositioned(container)
    Object.assign(panel.style, {
      top: `${inner.offsetTop}px`,
      left: `${inner.offsetLeft}px`,
      width: `${inner.offsetWidth}px`,
      height: `${Math.min(inner.offsetHeight, container.clientHeight - inner.offsetTop)}px`,
    })
    container.append(panel)
  }

  /* ── Download selected photos as a ZIP ──────────────────── */
  // Original first; fall back to the gallery's resized copy if that fails
  async function fetchImage(media) {
    for (const url of new Set([media.url, media.thumbUrl])) {
      try {
        const resp = await fetch(url)
        const buf = resp.ok ? await resp.arrayBuffer() : null
        if (buf && buf.byteLength) return { buf, contentType: resp.headers.get('content-type') || '' }
        console.warn(LOG, `Fetch failed for ${url}: ${buf ? 'empty response' : `HTTP ${resp.status}`}`)
      } catch (err) {
        console.warn(LOG, `Failed to fetch ${url}:`, err)
      }
    }
    return null
  }

  // chrome.downloads rejects names with path/reserved characters (e.g. "w/ Nav")
  function safeFilename(name) {
    return name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim()
  }

  // "Trunk / Tailgate / Lift Gate" → "trunk-tailgate-lift-gate"
  function slugify(text) {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '')
  }

  // picks: [{ id, type }] in ZIP order (regular → damage); setStatus(text | null)
  // reports progress, null meaning idle
  async function downloadSelected(gallery, picks, mediaUrls, setStatus) {
    if (picks.length === 0) return
    setStatus('Fetching photos…')

    const { vin, name } = findVehicle(gallery)
    const zipName = safeFilename(`${name || 'vehicle'} ${vin ? vin.slice(-6) : ''}`) + '.zip'

    // The order lives in the file names: one zero-padded sequence in panel
    // order (regular → damage), so a plain name sort matches it and the number
    // is the upload position — 01_regular.jpg … 30_damage_front-bumper.jpg.
    // Counted over the selected photos only, so unticking some leaves no gaps.
    const width = Math.max(2, String(picks.length).length)
    let completed = 0

    try {
      const files = (await Promise.all(picks.map(async ({ id, type }, seq) => {
        const media = mediaUrls[id]
        const result = await fetchImage(media)
        setStatus(`Fetching photos… (${++completed}/${picks.length})`)
        if (!result) return null
        const label = slugify(`${media.location} ${media.damageType}`)
        const ext = result.contentType.includes('png') ? 'png' : 'jpg'
        return { name: `${String(seq + 1).padStart(width, '0')}_${type}${label && `_${label}`}.${ext}`, buf: result.buf }
      }))).filter(Boolean)
      if (files.length === 0) return console.error(LOG, 'No photos were fetched — skipping ZIP')

      // Promise.all keeps panel order, so the archive's entry order matches too
      setStatus('Creating ZIP…')
      const zip = new JSZip()
      files.forEach(file => zip.file(file.name, file.buf))
      const dataUrl = 'data:application/zip;base64,' + await zip.generateAsync({ type: 'base64' })
      console.log(LOG, `Downloading ${zipName} (${files.length} files)`)

      // chrome.downloads (via the background script) sidesteps the page's CSP
      // on blob: URLs; a plain link covers test pages without extension APIs
      const runtime = globalThis.chrome?.runtime
      if (!runtime?.sendMessage) return fallbackDownload(dataUrl, zipName)
      runtime.sendMessage({ action: 'download', url: dataUrl, filename: zipName }, () => {
        if (!runtime.lastError) return
        console.error(LOG, 'Download message failed:', runtime.lastError)
        fallbackDownload(dataUrl, zipName)
      })
    } catch (err) {
      console.error(LOG, 'Failed to build ZIP:', err)
    } finally {
      setStatus(null)
    }
  }

  function fallbackDownload(href, download) {
    const a = document.body.appendChild(el('a', { href, download }))
    a.click()
    a.remove()
  }

  /* ── Download button in the slide-out header ────────────── */
  function injectDownloadButton(gallery) {
    const { container, closeBtn } = gallery
    if (container.querySelector('.eb-dl-btn')) return

    const btn = el('button', { type: 'button', className: 'eb-dl-btn', title: 'Download gallery photos', innerHTML: DOWNLOAD_ICON })
    btn.onclick = () => {
      // Re-locate in case the slide-out re-rendered since the button went in
      const current = findGallery() || gallery
      const { categories, mediaUrls } = parseGalleryData(current.inner)
      const count = Object.keys(mediaUrls).length
      if (count === 0) return console.warn(LOG, 'No photos found — gallery selectors may have changed')
      console.log(LOG, `Found ${count} photos`)
      buildSelectionPanel(current, categories, mediaUrls)
    }

    if (closeBtn && closeBtn.parentElement) {
      closeBtn.parentElement.insertBefore(btn, closeBtn)
    } else {
      // Anchor missing — still offer the feature via a floating button
      console.warn(LOG, 'Close-button anchor not found — selectors may have changed; using floating button')
      ensurePositioned(container)
      btn.classList.add('eb-dl-btn--floating')
      container.append(btn)
    }
    console.log(LOG, 'Download button injected')
  }

  /* ── Watch for the gallery slide-out ────────────────────── */
  function checkForGallery() {
    captureVehicle()
    const gallery = findGallery()
    if (gallery) injectDownloadButton(gallery)
    else removePanel() // gallery gone — drop any leftover panel
    // The panel can also vanish with a re-rendered slide-out, without a mouseleave
    if (preview?.root.isConnected && !document.querySelector('.eb-dl-panel')) hidePreview()
  }

  // Runs at document_idle (see the manifests), so the DOM is ready
  if (!document.getElementById('eb-dl-styles')) {
    document.head.append(el('style', { id: 'eb-dl-styles', textContent: eblockCSS }))
  }
  new MutationObserver(checkForGallery).observe(document.body, { childList: true, subtree: true })
  checkForGallery() // in case the gallery is already open
  console.log(LOG, 'Initialized')
})()
