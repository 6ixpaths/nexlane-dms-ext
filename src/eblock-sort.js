import sortCSS from './eblock-sort.css?inline'

;(function () {
  const LOG = '[EB Sort]'
  const LABEL = 'Year - Low to High'
  const STORAGE_KEY = 'nx-eb-year-sort'

  /* ── Selectors ─────────────────────────────────────────
   * Same rules as eblock.js: data-testid first, then stable library class
   * names, never a hashed one.  The sort control is a react-select: its
   * select__* classes come from the library (not eBlock's CSS modules), while
   * the css-<hash>-option classes beside them are emotion's and change on
   * every eBlock build — so those are copied off eBlock's own options rather
   * than written down here.
   */
  const SELECTORS = {
    sortSelect: '[id^="select-sort"]',
    sortValue: '.select__single-value',
    sortInput: '.select__control input',
    menuList: '.select__menu-list[role="listbox"]',
    option: '.select__option',
    selectedOption: '.select__option--is-selected',
    ourOption: '.eb-sort-option',
    listItem: 'li[data-testid="list-item"]',
    // "2024 Ford" — the primary title carries the year, also as its title attr
    itemTitle: '[class*="primaryTitle_"], [title]',
  }
  const SELECTED_CLASS = 'select__option--is-selected'
  const FOCUSED_CLASS = 'select__option--is-focused'
  // Our option goes right below this one
  const ANCHOR_RE = /^recently listed$/i
  const YEAR_RE = /^\s*((?:19|20)\d{2})\b/

  /* eBlock sorts on the server, which has no year order, so this sorts the
   * vehicles on the current page client-side.  It's remembered for the tab
   * (like eBlock's own sort, which lives in the URL) until another sort
   * option is picked.
   */
  let active = false
  try { active = sessionStorage.getItem(STORAGE_KEY) === '1' } catch {}

  /* ── The sort dropdown ─────────────────────────────────
   * react-select renders the menu only while it's open and throws it away on
   * close, so there's nothing to inject into until the user opens it: the
   * observer below calls this on every DOM change instead.
   */
  function menusFor(select) {
    // Normally the menu renders inside the control's container; recognise a
    // portalled one by its options
    return [...document.querySelectorAll(SELECTORS.menuList)].filter(
      menu => select.contains(menu) || [...menu.children].some(o => ANCHOR_RE.test(o.textContent.trim()))
    )
  }

  // Emotion styles the options, so clone one of eBlock's to pick up its
  // classes.  React doesn't know about the clone, so react-select never sees
  // its clicks — the document listener below handles them.
  function injectOption(menu) {
    const template = [...menu.children].find(o => o.matches(SELECTORS.option) && !o.matches(SELECTORS.selectedOption))
    if (!template || menu.querySelector(SELECTORS.ourOption)) return
    const option = template.cloneNode(true)
    option.className = `${template.className} eb-sort-option`
    option.classList.remove(FOCUSED_CLASS)
    option.removeAttribute('id')
    option.textContent = LABEL
    option.dataset.testid = `sort-${LABEL}`
    const anchor = [...menu.children].find(o => ANCHOR_RE.test(o.textContent.trim()))
    anchor ? anchor.after(option) : menu.append(option)
  }

  /* Mark ours as the selected option while it's active, and un-mark eBlock's,
   * by swapping the emotion classes between them.  The menu is rebuilt from
   * scratch on each open, so there's nothing to restore afterwards.
   */
  function syncMenu(menu) {
    injectOption(menu)
    const ours = menu.querySelector(SELECTORS.ourOption)
    if (!ours) return
    const options = [...menu.children].filter(o => o.matches(SELECTORS.option) && o !== ours)
    const theirs = options.find(o => o.matches(SELECTORS.selectedOption))
    const selectedClass = emotionClass(theirs)
    const plainClass = emotionClass(options.find(o => !o.matches(SELECTORS.selectedOption)))
    if (active && theirs) {
      setEmotionClass(theirs, plainClass)
      theirs.classList.remove(SELECTED_CLASS)
    }
    ours.classList.toggle(SELECTED_CLASS, active)
    setEmotionClass(ours, (active ? selectedClass : plainClass) || emotionClass(ours))
  }

  const emotionClass = option => option && [...option.classList].find(c => c.startsWith('css-'))

  function setEmotionClass(option, cls) {
    if (!cls || option.classList.contains(cls)) return
    option.classList.remove(emotionClass(option))
    option.classList.add(cls)
  }

  // The closed control shows the chosen option's label; React owns that node
  // but never reads it back, so writing ours in is safe, and the observer puts
  // it back whenever eBlock re-renders the control.
  function syncValue(select) {
    const value = select.querySelector(SELECTORS.sortValue)
    if (!value) return
    if (active) {
      if (value.textContent !== LABEL) {
        ebLabel = ebLabel || value.textContent
        value.textContent = LABEL
      }
    } else if (ebLabel && value.textContent === LABEL) {
      value.textContent = ebLabel
      ebLabel = null
    }
  }
  let ebLabel = null

  // react-select keeps the menu open after our click (the clone isn't one of
  // its options, and it isn't an outside click either), so close it the way
  // the keyboard does
  function closeMenu(select) {
    select.querySelector(SELECTORS.sortInput)?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true })
    )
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

  // Idempotent — runs on every DOM change, so it re-applies itself when
  // eBlock re-renders the dropdown or loads a new page of vehicles
  function sync() {
    const select = document.querySelector(SELECTORS.sortSelect)
    if (select) {
      for (const menu of menusFor(select)) syncMenu(menu)
      syncValue(select)
    }
    // Only sort on the buy pages (where the sort dropdown is)
    const lists = select && active ? new Set([...document.querySelectorAll(SELECTORS.listItem)].map(li => li.parentElement)) : new Set()
    for (const list of document.querySelectorAll('.eb-sort-list')) if (!lists.has(list)) unsortList(list)
    for (const list of lists) sortList(list)
  }

  function setActive(on) {
    if (on === active) return
    active = on
    try { on ? sessionStorage.setItem(STORAGE_KEY, '1') : sessionStorage.removeItem(STORAGE_KEY) } catch {}
    sync()
    console.log(LOG, on ? `Sorted by ${LABEL}` : 'Back to eBlock order')
  }

  // Capture phase, so this runs before react-select's own click handling
  document.addEventListener('click', e => {
    const option = e.target.closest?.(SELECTORS.option)
    if (!option) return
    const select = document.querySelector(SELECTORS.sortSelect)
    if (!select || !menusFor(select).some(menu => menu.contains(option))) return
    if (option.matches(SELECTORS.ourOption)) {
      // Not react-select's option: keep the click to ourselves and close up
      e.preventDefault()
      e.stopPropagation()
      ebLabel = ebLabel || select.querySelector(SELECTORS.sortValue)?.textContent || null
      setActive(true)
      closeMenu(select)
    } else {
      // One of eBlock's — drop our sort and let react-select handle it.
      // Write its label in ourselves too: picking the option react-select
      // already holds doesn't re-render the control, which would otherwise
      // leave our label sitting there.
      ebLabel = null
      setActive(false)
      const value = select.querySelector(SELECTORS.sortValue)
      if (value) value.textContent = option.textContent.trim()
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
