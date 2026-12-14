import sortCSS from './eblock-sort.css?inline'

;(function () {
  const LOG = '[EB Sort]'
  const LABEL = 'Year - Low to High'
  const STORAGE_KEY = 'nx-eb-year-sort'

  /* ── Selectors ─────────────────────────────────────────
   * Same rules as eblock.js: data-testid first, CSS-module class *prefixes*
   * second, never a full hashed class name.
   */
  const SELECTORS = {
    orderBy: '[data-testid="orderBy-radio-facet-group"]',
    radio: '[class*="radio_"]',
    ourOption: '.eb-sort-option',
    listItem: 'li[data-testid="list-item"]',
    // "2024 Ford" — the primary title carries the year, also as its title attr
    itemTitle: '[class*="primaryTitle_"], [title]',
  }
  const YEAR_RE = /^\s*((?:19|20)\d{2})\b/

  /* eBlock sorts on the server, which has no year order, so this sorts the
   * vehicles on the current page client-side.  It's remembered for the tab
   * (like eBlock's own orderBy, which lives in the URL) until another
   * Order By option is picked.
   */
  let active = false
  try { active = sessionStorage.getItem(STORAGE_KEY) === '1' } catch {}

  // eBlock marks the chosen option with a selected_<hash> class on its radio.
  // While ours is active that's stripped (and remembered here) so only ours
  // shows as selected.
  const stripped = new Map() // radio → class
  const selectedClasses = radio => [...radio.classList].filter(c => c.startsWith('selected_'))

  // Clone an existing option so ours picks up eBlock's (hashed) classes.
  // React doesn't know about the clone, so eBlock's router never sees its
  // clicks — the document listener below handles them.
  function injectOption(group) {
    const template = group.querySelector('ul > li')
    if (!template || group.querySelector(SELECTORS.ourOption)) return
    const option = template.cloneNode(true)
    option.classList.add('eb-sort-option')
    const link = option.querySelector('a')
    link.setAttribute('href', '#')
    link.dataset.testid = `orderBy-${LABEL}`
    link.lastElementChild.textContent = LABEL
    for (const radio of option.querySelectorAll(SELECTORS.radio)) radio.classList.remove(...selectedClasses(radio))
    template.parentElement.append(option)
  }

  function syncOrderBy(group) {
    injectOption(group)
    group.querySelector(SELECTORS.ourOption)?.classList.toggle('eb-sort-option--selected', active)
    if (!active) return
    for (const radio of group.querySelectorAll(SELECTORS.radio)) {
      if (radio.closest(SELECTORS.ourOption)) continue
      for (const cls of selectedClasses(radio)) {
        radio.classList.remove(cls)
        stripped.set(radio, cls)
      }
    }
  }

  function restoreOrderBy() {
    for (const [radio, cls] of stripped) radio.classList.add(cls)
    stripped.clear()
  }

  function readYear(item) {
    for (const node of item.querySelectorAll(SELECTORS.itemTitle)) {
      const m = (node.getAttribute('title') || node.textContent).match(YEAR_RE)
      if (m) return Number(m[1])
    }
    return null
  }

  /* Reorder with CSS `order` instead of moving nodes: React keeps owning the
   * DOM order, so its own updates (bids, timers, new pages) and switching back
   * to an eBlock order can't be scrambled.  The sort is stable, so vehicles
   * of the same year keep eBlock's order; anything without a year goes last.
   */
  function sortList(list) {
    const ranked = [...list.children].map((node, i) => ({
      node,
      i,
      year: (node.matches(SELECTORS.listItem) && readYear(node)) || Infinity,
    }))
    ranked.sort((a, b) => a.year - b.year || a.i - b.i)
    list.classList.add('eb-sort-list')
    ranked.forEach(({ node }, n) => {
      if (node.style.order !== String(n)) node.style.order = n
    })
  }

  function unsortList(list) {
    list.classList.remove('eb-sort-list')
    for (const node of list.children) node.style.removeProperty('order')
  }

  // Idempotent — runs on every DOM change, so it re-applies itself when eBlock
  // re-renders the facet group or loads a new page of vehicles
  function sync() {
    const group = document.querySelector(SELECTORS.orderBy)
    if (group) syncOrderBy(group)
    // Only sort on the buy page (where the Order By group is)
    const lists = group && active ? new Set([...document.querySelectorAll(SELECTORS.listItem)].map(li => li.parentElement)) : new Set()
    for (const list of document.querySelectorAll('.eb-sort-list')) if (!lists.has(list)) unsortList(list)
    for (const list of lists) sortList(list)
  }

  function setActive(on) {
    if (on === active) return
    active = on
    try { on ? sessionStorage.setItem(STORAGE_KEY, '1') : sessionStorage.removeItem(STORAGE_KEY) } catch {}
    if (!on) restoreOrderBy()
    sync()
    console.log(LOG, on ? `Sorted by ${LABEL}` : 'Back to eBlock order')
  }

  // Capture phase, so this runs before eBlock's own (React) click handling
  document.addEventListener('click', e => {
    const link = e.target.closest?.(`${SELECTORS.orderBy} a`)
    if (!link) return
    if (link.closest(SELECTORS.ourOption)) {
      e.preventDefault()
      setActive(true)
    } else {
      setActive(false) // an eBlock option — restore its selection, then let eBlock handle it
    }
  }, true)

  // Runs at document_idle (see the manifests), so the DOM is ready
  if (!document.getElementById('eb-sort-styles')) {
    document.head.append(Object.assign(document.createElement('style'), { id: 'eb-sort-styles', textContent: sortCSS }))
  }
  new MutationObserver(sync).observe(document.body, { childList: true, subtree: true })
  sync()
  console.log(LOG, 'Initialized')
})()
