import JSZip from 'jszip'
import eblockCSS from './eblock.css?inline'

;(function () {
  const LOG = '[EB Downloader]'
  const FETCH_CONCURRENCY = 6
  let warnedAnchorMissing = false

  /* ── Selectors ─────────────────────────────────────────
   * eBlock is built with CSS modules, so every class carries a build hash
   * (photoContainer_add9193) that changes on redeploy.  Anchor on, in
   * priority order:
   *   1. data-testid attributes          (least likely to change)
   *   2. alt text / URL shapes
   *   3. CSS-module class *prefixes*     ([class*="isDamagePhoto"])
   * Never anchor on a full hashed class name.  If the button stops appearing,
   * check the console for "[EB Downloader]" warnings and update this block.
   */
  const SELECTORS = {
    // Gallery slide-out: a header (title + close button) above a scrolling inner
    slideInner: '[data-testid="slide-out-inner"]',
    slideTitle: '[data-testid="slide-title"]',
    closeBtn: '[data-testid="slideOut-close-button"]',
    photos: '[data-testid="photos"]',
    photoButton: 'button[data-testid^="photo-"]',
    photoItem: 'li',
    // Damage photos have an isDamagePhoto_<hash> container and a location
    // caption ("Front Bumper").  Every <img> is alt="Damaged item: N"
    // regardless, so alt text can't tell the two apart.
    damagePhoto: '[class*="isDamagePhoto"]',
    damageLocation: '[class*="location_"]',
    // Sits beside the location; empty in every photo seen so far
    damageType: '[class*="type_"]',
    // Vehicle detail page (behind the gallery)
    vinBarcode: 'img[alt="vin barcode" i], img[src*="/barcode/"]',
    vinNumber: '[class*="vinNumber_"]',
    vinLabel: 'p, span, dt, th, label',
    vehicleTitle: 'h1, h2, h3, h4',
  }
  const GALLERY_TITLE_RE = /photos/i
  const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/
  const VIN_TEXT_RE = /\b(?=[A-HJ-NPR-Z0-9]*\d)(?=[A-HJ-NPR-Z0-9]*[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}\b/
  const VIN_BARCODE_RE = /\/([A-HJ-NPR-Z0-9]{17})\.(?:png|svg|gif|jpe?g)\b/i
  const VEHICLE_TITLE_RE = /^(19|20)\d{2}\s+[a-z]/i

  /* ── Locate the gallery slide-out ───────────────────────
   * Primary: the photo list's slide-out — the inner's parent also holds the
   * header with the close button.
   * Fallback: a slide-out titled "Photos" whose next section holds photo
   * buttons, in case the list's testid changes.
   * Returns { container, inner, closeBtn } — closeBtn may be null.
   */
  function findGallery() {
    for (const photos of document.querySelectorAll(SELECTORS.photos)) {
      const inner = photos.closest(SELECTORS.slideInner)
      if (inner && inner.parentElement) {
        const container = inner.parentElement
        return { container, inner, closeBtn: container.querySelector(SELECTORS.closeBtn) }
      }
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

  /* ── Vehicle title + VIN for the ZIP filename ────────────
   * Neither is in the gallery: both live on the vehicle detail page.  Cache
   * them per URL whenever they're rendered so they're still available if the
   * detail page is unmounted or hidden once the gallery opens.  The cache is
   * refreshed whenever a different VIN renders, so switching vehicles on the
   * same path (e.g. a list/detail split view) can't leave a stale VIN behind.
   */
  let cachedVehicle = null // { path, vin, name }

  function readVinFromPage() {
    for (const img of document.querySelectorAll(SELECTORS.vinBarcode)) {
      const m = (img.getAttribute('src') || '').match(VIN_BARCODE_RE)
      if (m) return { vin: m[1].toUpperCase(), el: img }
    }
    for (const el of document.querySelectorAll(SELECTORS.vinNumber)) {
      const vin = el.textContent.replace(/\s+/g, '').toUpperCase()
      if (VIN_RE.test(vin)) return { vin, el }
    }
    return null
  }

  // Last resort, only at download time (it walks a lot of elements): find a
  // "VIN" label and read the number from its parent, whatever the classes are.
  function readVinByLabel(gallery) {
    for (const label of document.querySelectorAll(SELECTORS.vinLabel)) {
      if (label.childElementCount > 0 || label.textContent.trim().toUpperCase() !== 'VIN') continue
      const parent = label.parentElement
      if (!parent || gallery.container.contains(parent)) continue
      const m = parent.textContent.toUpperCase().replace(/^\s*VIN/, '').match(VIN_TEXT_RE)
      if (m) return { vin: m[0], el: parent }
    }
    return null
  }

  // The title ("2015 smart fortwo Pure") is the "<year> <make>…" heading that
  // sits closest to the VIN in the DOM — closest keeps us inside this
  // vehicle's detail panel rather than another vehicle's card on the page.
  function readVehicleName(vinEl) {
    let best = null
    let bestDepth = -1
    for (const heading of document.querySelectorAll(SELECTORS.vehicleTitle)) {
      const text = heading.textContent.replace(/\s+/g, ' ').trim()
      if (text.length > 100 || !VEHICLE_TITLE_RE.test(text)) continue
      let shared = heading
      while (shared && !shared.contains(vinEl)) shared = shared.parentElement
      let depth = 0
      for (let el = shared; el; el = el.parentElement) depth++
      if (depth > bestDepth) {
        best = text
        bestDepth = depth
      }
    }
    return best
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

  /* ── Inject styles ──────────────────────────────────────── */
  function injectStyles() {
    if (document.getElementById('eb-dl-styles')) return
    const style = document.createElement('style')
    style.id = 'eb-dl-styles'
    style.textContent = eblockCSS
    document.head.appendChild(style)
  }

  /* ── Parse gallery photos into regular / damage ──────────
   * The list is one flat <ul>: damage photos first, then regular ones.  Each
   * thumbnail <img> is a resized rendition
   *   https://media.prod.eblock.e.inc/w_800,h_600,c_f,v1/<id>/images/X.jpg
   * and dropping the transform options before the version segment serves the
   * original upload (1441×1080 vs 800×600).  Asking for a bigger w_/h_
   * instead just upscales, so don't.  The thumbnail URL is the media id.
   */
  const TRANSFORM_RE = /^(https?:\/\/[^/]+\/)[^/]*,(v\d+\/)/

  function readText(root, selector) {
    const el = root.querySelector(selector)
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''
  }

  function parseGalleryData(inner) {
    const regular = []
    const damage = []
    const mediaUrls = {}

    inner.querySelectorAll(SELECTORS.photoButton).forEach(btn => {
      const img = btn.querySelector('img[src]')
      const thumbUrl = img && (img.currentSrc || img.src)
      if (!thumbUrl || mediaUrls[thumbUrl]) return

      const item = btn.closest(SELECTORS.photoItem) || btn.parentElement
      const location = readText(item, SELECTORS.damageLocation)
      const damageType = readText(item, SELECTORS.damageType)
      const isDamage = item.matches(SELECTORS.damagePhoto) || !!item.querySelector(SELECTORS.damagePhoto) || !!location

      mediaUrls[thumbUrl] = { url: thumbUrl.replace(TRANSFORM_RE, '$1$2'), thumbUrl, location, damageType }
      ;(isDamage ? damage : regular).push(thumbUrl)
    })

    // Panel order is ZIP order: regular → damage
    const categories = [
      { type: 'regular', label: `Regular photos (${regular.length})`, ids: regular },
      { type: 'damage', label: `Damage photos (${damage.length})`, ids: damage },
    ]
    return { categories, mediaUrls }
  }

  /* ── Build selection panel ──────────────────────────────── */
  function buildSelectionPanel(gallery, categories, mediaUrls) {
    // Remove any leftover panel from a previous open of the gallery
    const existing = document.querySelector('.eb-dl-panel')
    if (existing) existing.remove()

    const panel = document.createElement('div')
    panel.className = 'eb-dl-panel'

    const header = document.createElement('div')
    header.className = 'eb-dl-panel-header'
    header.innerHTML = '<span>Select photos to download</span>'
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'eb-dl-panel-close'
    closeBtn.textContent = '✕'
    closeBtn.addEventListener('click', () => panel.remove())
    header.appendChild(closeBtn)
    panel.appendChild(header)

    const body = document.createElement('div')
    body.className = 'eb-dl-panel-body'

    categories.forEach(cat => {
      if (cat.ids.length === 0) return

      const section = document.createElement('div')
      section.className = 'eb-dl-section'

      const sectionHeader = document.createElement('label')
      sectionHeader.className = 'eb-dl-section-header'

      const selectAll = document.createElement('input')
      selectAll.type = 'checkbox'
      selectAll.checked = true
      selectAll.className = 'eb-dl-select-all'

      const sectionLabel = document.createElement('span')
      sectionLabel.textContent = cat.label

      sectionHeader.appendChild(selectAll)
      sectionHeader.appendChild(sectionLabel)
      section.appendChild(sectionHeader)

      const grid = document.createElement('div')
      grid.className = 'eb-dl-grid'

      cat.ids.forEach((id, i) => {
        const media = mediaUrls[id]
        const item = document.createElement('label')
        item.className = 'eb-dl-item'

        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = true
        cb.dataset.mediaId = id
        cb.dataset.category = cat.type

        const thumb = document.createElement('div')
        thumb.className = 'eb-dl-thumb'
        thumb.style.backgroundImage = `url("${media.thumbUrl}")`

        // Damage photos keep their location so they're easy to tell apart
        const num = document.createElement('span')
        num.className = 'eb-dl-num'
        num.textContent = media.location ? `${i + 1} · ${media.location}` : String(i + 1)
        if (media.location) num.title = media.location

        item.appendChild(cb)
        item.appendChild(thumb)
        item.appendChild(num)
        grid.appendChild(item)
      })

      // Select-all toggle
      selectAll.addEventListener('change', () => {
        grid.querySelectorAll('input[type="checkbox"]').forEach(cb => {
          cb.checked = selectAll.checked
        })
      })
      // Update select-all when individual checkboxes change
      grid.addEventListener('change', () => {
        const cbs = grid.querySelectorAll('input[type="checkbox"]')
        selectAll.checked = Array.from(cbs).every(cb => cb.checked)
        selectAll.indeterminate = !selectAll.checked && Array.from(cbs).some(cb => cb.checked)
      })

      section.appendChild(grid)
      body.appendChild(section)
    })

    panel.appendChild(body)

    // Download button
    const footer = document.createElement('div')
    footer.className = 'eb-dl-panel-footer'

    const dlBtn = document.createElement('button')
    dlBtn.type = 'button'
    dlBtn.className = 'eb-dl-download-btn'
    dlBtn.textContent = 'Download Selected'
    dlBtn.addEventListener('click', () => downloadSelected(gallery, panel, mediaUrls))
    footer.appendChild(dlBtn)
    panel.appendChild(footer)

    // Overlay the photo list (not the slide-out header).  The inner scrolls,
    // so host the panel in its parent and match the inner's box — otherwise
    // the panel would scroll away with the thumbnails.  Kept inside the
    // slide-out's DOM so clicks on it don't count as "outside" the slide-out.
    const { container, inner } = gallery
    if (getComputedStyle(container).position === 'static') {
      container.style.position = 'relative'
    }
    Object.assign(panel.style, {
      top: `${inner.offsetTop}px`,
      left: `${inner.offsetLeft}px`,
      width: `${inner.offsetWidth}px`,
      height: `${Math.min(inner.offsetHeight, container.clientHeight - inner.offsetTop)}px`,
      right: 'auto',
      bottom: 'auto',
    })
    container.appendChild(panel)
  }

  /* ── Download selected photos as ZIP ────────────────────── */
  // Original first; fall back to the gallery's resized copy if that fails.
  async function fetchImage(media) {
    for (const url of new Set([media.url, media.thumbUrl])) {
      try {
        const resp = await fetch(url)
        if (!resp.ok) {
          console.warn(LOG, `Fetch failed for ${url}: HTTP ${resp.status}`)
          continue
        }
        const buf = await resp.arrayBuffer()
        if (buf.byteLength === 0) {
          console.warn(LOG, `Empty response for ${url}`)
          continue
        }
        return { buf, contentType: resp.headers.get('content-type') || '' }
      } catch (err) {
        console.warn(LOG, `Failed to fetch ${url}:`, err)
      }
    }
    return null
  }

  // chrome.downloads rejects names containing path/reserved characters
  // (e.g. "w/ Nav" in a trim) — swap them out rather than fail the download.
  function safeFilename(name) {
    return name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim()
  }

  // "Trunk / Tailgate / Lift Gate" → "trunk-tailgate-lift-gate"
  function slugify(text) {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '')
  }

  async function downloadSelected(gallery, panel, mediaUrls) {
    const checked = Array.from(panel.querySelectorAll('.eb-dl-grid input[type="checkbox"]:checked'))
    if (checked.length === 0) return

    const dlBtn = panel.querySelector('.eb-dl-download-btn')
    const originalText = dlBtn.textContent
    dlBtn.disabled = true
    dlBtn.textContent = 'Fetching photos…'

    const { vin, name } = findVehicle(gallery)
    const zipName = safeFilename(`${name || 'vehicle'} ${vin ? vin.slice(-6) : ''}`) + '.zip'

    // The order lives in the file names: one zero-padded sequence across the
    // whole ZIP, following panel order (regular → damage), so a plain name
    // sort matches it and the number is the upload position — e.g.
    // 01_regular.jpg … 30_damage_front-bumper.jpg.  Numbered over the
    // selected photos only, so unticking some leaves no gaps.
    const width = Math.max(2, String(checked.length).length)
    const jobs = checked.map((cb, seq) => {
      const media = mediaUrls[cb.dataset.mediaId]
      const label = media ? slugify(`${media.location} ${media.damageType}`) : ''
      return {
        media,
        base: `${String(seq + 1).padStart(width, '0')}_${cb.dataset.category}${label ? `_${label}` : ''}`,
      }
    })

    // Fetch a few at a time — the originals are ~250 KB each
    const results = new Array(jobs.length)
    let next = 0
    let completed = 0
    async function worker() {
      while (next < jobs.length) {
        const i = next++
        results[i] = jobs[i].media ? await fetchImage(jobs[i].media) : null
        completed++
        dlBtn.textContent = `Fetching photos… (${completed}/${jobs.length})`
      }
    }
    await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, worker))

    // Add in panel order so the archive's own entry order matches too
    const zip = new JSZip()
    let added = 0
    jobs.forEach((job, i) => {
      const result = results[i]
      if (!result) return
      const filename = `${job.base}.${result.contentType.includes('png') ? 'png' : 'jpg'}`
      zip.file(filename, result.buf)
      added++
      console.log(LOG, `Added ${filename} (${result.buf.byteLength} bytes)`)
    })

    if (added === 0) {
      console.error(LOG, 'No photos were successfully fetched — skipping ZIP')
      dlBtn.textContent = originalText
      dlBtn.disabled = false
      return
    }

    dlBtn.textContent = 'Creating ZIP…'
    console.log(LOG, `Generating ${zipName} with ${added} files…`)

    try {
      const base64 = await zip.generateAsync({ type: 'base64' })
      const dataUrl = 'data:application/zip;base64,' + base64

      // Use chrome.downloads API if available (bypasses CSP blob: restrictions)
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage(
          { action: 'download', url: dataUrl, filename: zipName },
          () => {
            if (chrome.runtime.lastError) {
              console.error(LOG, 'Download message failed:', chrome.runtime.lastError)
              fallbackDownload(dataUrl, zipName)
            }
          }
        )
      } else {
        fallbackDownload(dataUrl, zipName)
      }
    } catch (err) {
      console.error(LOG, 'Failed to generate ZIP:', err)
    }

    dlBtn.textContent = originalText
    dlBtn.disabled = false
  }

  function fallbackDownload(dataUrl, filename) {
    const a = document.createElement('a')
    a.href = dataUrl
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  /* ── Inject download button into the slide-out header ───── */
  function injectDownloadButton(gallery) {
    const { container, closeBtn } = gallery
    if (container.querySelector('.eb-dl-btn')) return

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'eb-dl-btn'
    btn.title = 'Download gallery photos'
    btn.setAttribute('aria-label', 'Download gallery photos')
    btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`

    btn.addEventListener('click', () => {
      // Re-locate in case the slide-out re-rendered since the button went in
      const current = findGallery() || gallery
      const { categories, mediaUrls } = parseGalleryData(current.inner)
      const count = Object.keys(mediaUrls).length
      if (count === 0) {
        console.warn(LOG, 'No photos found — gallery selectors may have changed')
        return
      }
      console.log(LOG, `Found ${count} photos`)
      buildSelectionPanel(current, categories, mediaUrls)
    })

    if (closeBtn && closeBtn.parentElement) {
      // Sit right next to the close button
      closeBtn.parentElement.insertBefore(btn, closeBtn)
    } else {
      // Anchor missing — still offer the feature via a floating button
      if (!warnedAnchorMissing) {
        console.warn(LOG, 'Close-button anchor not found — selectors may have changed; using floating button')
        warnedAnchorMissing = true
      }
      if (getComputedStyle(container).position === 'static') {
        container.style.position = 'relative'
      }
      btn.classList.add('eb-dl-btn--floating')
      container.appendChild(btn)
    }
    console.log(LOG, 'Download button injected')
  }

  /* ── Observe for the gallery slide-out ──────────────────── */
  function checkForGallery() {
    captureVehicle()
    const gallery = findGallery()
    if (gallery) {
      injectDownloadButton(gallery)
    } else {
      // Gallery is gone — drop any leftover selection panel
      const stalePanel = document.querySelector('.eb-dl-panel')
      if (stalePanel) stalePanel.remove()
    }
  }

  function observeGallery() {
    const observer = new MutationObserver(checkForGallery)
    observer.observe(document.body, { childList: true, subtree: true })
    console.log(LOG, 'Observing for gallery slide-out')

    // Also check immediately in case the gallery is already open
    checkForGallery()
  }

  /* ── Init ───────────────────────────────────────────────── */
  function init() {
    injectStyles()
    observeGallery()
    console.log(LOG, 'Initialized')
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
