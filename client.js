/**
 * Client half of the memory-book bundle: the sidebar entry and the memory page.
 *
 * Everything durable lives in the Host document, read through `/memory-book/state`
 * and written through `/memory-book/persona`. The page itself only renders: the
 * sections, the code-composed memoir, and a small portrait chart drawn as SVG.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sticky-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'memory-book'
    const NS = 'memory-book'
    const STATE_ROUTE = '/memory-book/state'
    const PERSONA_ROUTE = '/memory-book/persona'
    const ASSET_BASE = '/memory-book/asset/'

    function messageOf(error) {
      if (error instanceof Error && error.message !== '') return error.message
      return String(error)
    }

    /** Replace `{name}` placeholders without depending on the translate seat's syntax. */
    function fill(text, values) {
      return String(text).replace(/\{(\w+)\}/g, (whole, key) =>
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : whole,
      )
    }

    function shortDate(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      return `${date.getMonth() + 1}月${date.getDate()}日`
    }

    /** Notes shown on one memoir page. */
    const PAGE_SIZE = 3

    /** Paper tints for the sticky notes; the ink stays dark in both themes. */
    const PAPERS = [
      { bg: '#fdf1b8', ink: '#4b3d10' },
      { bg: '#ffdbe4', ink: '#5b2434' },
      { bg: '#d8e9ff', ink: '#173a5e' },
      { bg: '#daf2d5', ink: '#1e4526' },
      { bg: '#e9ddff', ink: '#3b2a5e' },
      { bg: '#ffe4cd', ink: '#5b3116' },
    ]

    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

    /** Split a `YYYY-MM-DD` key into the two lines a note shows. */
    function dateParts(key) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ''))
      if (match === null) return { day: String(key ?? ''), week: '' }
      const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      return { day: `${Number(match[2])}月${Number(match[3])}日`, week: WEEKDAYS[date.getDay()] ?? '' }
    }

    /** Keep one day's paper colour stable as newer notes arrive. */
    function paperOf(key) {
      let sum = 0
      for (const character of String(key ?? '')) sum += character.charCodeAt(0)
      return PAPERS[sum % PAPERS.length]
    }

    async function loadState(signal) {
      const response = await fetch(STATE_ROUTE, {
        method: 'GET',
        cache: 'no-store',
        headers: { accept: 'application/json' },
        signal,
      })
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? `HTTP ${response.status}`)
      return data
    }

    async function savePersona(text) {
      const response = await fetch(PERSONA_ROUTE, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-memory-book': '1' },
        body: JSON.stringify({ text }),
      })
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? `HTTP ${response.status}`)
      return data
    }

    /** Decorative artwork; a missing file just leaves the layout plain. */
    function Art(props) {
      const [failed, setFailed] = React.useState(false)
      if (failed) return null
      return h('img', {
        className: props.className,
        src: `${ASSET_BASE}${props.name}`,
        alt: props.alt ?? '',
        loading: 'lazy',
        decoding: 'async',
        onError: () => setFailed(true),
      })
    }

    function PanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
          style: { display: 'block' },
        },
        h('path', { d: 'M4.75 5.5A1.75 1.75 0 0 1 6.5 3.75h11A1.75 1.75 0 0 1 19.25 5.5v13A1.75 1.75 0 0 1 17.5 20.25h-11A1.75 1.75 0 0 1 4.75 18.5Z' }),
        h('path', { d: 'M8.25 8.25h7.5M8.25 12h7.5M8.25 15.75h4.5' }),
      )
    }

    /** Render `**bold**` spans inside one line of composed memoir text. */
    function inline(text) {
      const parts = []
      const pattern = /\*\*([^*]+)\*\*/g
      let last = 0
      let match
      let index = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) parts.push(text.slice(last, match.index))
        parts.push(h('strong', { key: `b${index++}` }, match[1]))
        last = match.index + match[0].length
      }
      if (last < text.length) parts.push(text.slice(last))
      return parts.length === 0 ? text : parts
    }

    /** Turn the composed memoir into simple blocks: headings, bullets, quotes, paragraphs. */
    function memoirBlocks(text) {
      const blocks = []
      let bullets = null
      let index = 0
      const flush = () => {
        if (bullets !== null) {
          blocks.push(h('ul', { key: `ul${index++}`, className: 'mb-list' }, bullets))
          bullets = null
        }
      }
      for (const raw of String(text ?? '').split('\n')) {
        const line = raw.trimEnd()
        if (line.trim() === '') {
          flush()
          continue
        }
        if (line.startsWith('## ')) {
          flush()
          blocks.push(h('h4', { key: `h${index++}`, className: 'mb-memoirHead' }, line.slice(3)))
          continue
        }
        if (line.startsWith('# ')) {
          flush()
          blocks.push(h('h3', { key: `h${index++}`, className: 'mb-memoirTitle' }, line.slice(2)))
          continue
        }
        if (line.startsWith('- ')) {
          bullets = bullets ?? []
          bullets.push(h('li', { key: `li${index++}` }, inline(line.slice(2))))
          continue
        }
        if (line.startsWith('> ')) {
          flush()
          blocks.push(h('blockquote', { key: `q${index++}`, className: 'mb-quote' }, inline(line.slice(2))))
          continue
        }
        if (line.trim() === '---') {
          flush()
          blocks.push(h('hr', { key: `hr${index++}`, className: 'mb-hr' }))
          continue
        }
        flush()
        blocks.push(h('p', { key: `p${index++}`, className: 'mb-para' }, inline(line)))
      }
      flush()
      return blocks
    }

    /** The portrait: one stacked depth bar and fourteen days of mention bars. */
    function MemoryPortrait(props) {
      const stats = props.stats ?? { deep: 0, shallow: 0 }
      const days = Array.isArray(props.activity) ? props.activity : []
      const width = 640
      const height = 176
      const padX = 16
      const barY = 34
      const barWidth = width - padX * 2
      const barHeight = 12
      const total = Math.max(1, stats.deep + stats.shallow)
      const deepWidth = Math.round(barWidth * (stats.deep / total))
      const chartY = 112
      const chartHeight = 44
      const peak = Math.max(1, ...days.map((day) => day.mentions ?? 0))
      const slot = barWidth / Math.max(1, days.length)
      const bars = days.map((day, index) => {
        const value = Math.max(0, day.mentions ?? 0)
        const heightPx = value === 0 ? 2 : Math.max(3, Math.round(chartHeight * (value / peak)))
        return h('rect', {
          key: `bar${index}`,
          x: padX + index * slot + 2,
          y: chartY + chartHeight - heightPx,
          width: Math.max(3, slot - 6),
          height: heightPx,
          rx: 2,
          className: value === 0 ? 'mb-chartBar mb-chartBarEmpty' : 'mb-chartBar',
        })
      })
      return h(
        'svg',
        {
          viewBox: `0 0 ${width} ${height}`,
          className: 'mb-portrait',
          role: 'img',
          'aria-label': `${props.labelDeep} ${stats.deep} / ${props.labelShallow} ${stats.shallow}`,
        },
        h('text', { x: padX, y: 16, className: 'mb-chartTitle' }, props.labelDeep),
        h('text', { x: padX + barWidth, y: 16, textAnchor: 'end', className: 'mb-chartLabel' }, `${stats.deep}`),
        h('text', { x: padX, y: barY + barHeight + 16, className: 'mb-chartLabel' }, props.labelShallow),
        h('text', { x: padX + barWidth, y: barY + barHeight + 16, textAnchor: 'end', className: 'mb-chartLabel' }, `${stats.shallow}`),
        h('rect', { x: padX, y: barY, width: barWidth, height: barHeight, rx: 6, className: 'mb-chartTrack' }),
        h('rect', { x: padX, y: barY, width: deepWidth, height: barHeight, rx: 6, className: 'mb-chartDeep' }),
        h('text', { x: padX, y: chartY - 10, className: 'mb-chartTitle' }, props.labelRecent),
        ...bars,
        h(
          'text',
          { x: padX, y: height - 6, className: 'mb-chartLabel' },
          days.length > 0 ? shortDate(days[0].date) : '—',
        ),
        h(
          'text',
          { x: padX + barWidth, y: height - 6, textAnchor: 'end', className: 'mb-chartLabel' },
          days.length > 0 ? shortDate(days[days.length - 1].date) : '—',
        ),
      )
    }

    const CSS = `
.mb-page{position:relative;box-sizing:border-box;display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.6;background:radial-gradient(120% 80% at 12% -12%,color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent),transparent 62%),radial-gradient(90% 70% at 94% -8%,color-mix(in srgb,#ffb877 16%,transparent),transparent 58%),var(--dsw-alias-bg-base)}
.mb-page:before{content:"";position:absolute;inset:0;background-image:url(/memory-book/asset/wash.webp);background-size:cover;background-position:center top;background-repeat:no-repeat;opacity:.5;pointer-events:none;-webkit-mask-image:linear-gradient(180deg,#000 0%,#000 52%,transparent 96%);mask-image:linear-gradient(180deg,#000 0%,#000 52%,transparent 96%)}
.mb-page>*{position:relative;z-index:1}
.mb-page *{box-sizing:border-box}
.mb-header{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;width:calc(100% - clamp(32px,7vw,88px));max-width:1180px;margin:16px auto 0;padding:14px 18px;border:.5px solid var(--dsw-alias-border-l1);border-radius:16px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 84%,transparent);box-shadow:0 18px 40px -34px rgba(0,0,0,.6)}
[data-platform='darwin'] .mb-header{margin-top:calc(16px + var(--dsh-frame-top-clearance,0px))}
.mb-headerRight{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.mb-headerThumb{width:92px;height:54px;flex:none;border-radius:10px;object-fit:cover;border:1px solid var(--dsw-alias-border-l1);box-shadow:0 6px 16px -12px rgba(0,0,0,.7)}
@media (max-width:820px){.mb-headerThumb{display:none}}
.mb-heading{display:flex;align-items:center;gap:10px;min-width:0}
.mb-title{margin:0;font-size:20px;font-weight:500;line-height:28px}
.mb-sub{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.mb-tools{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.mb-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:20px;cursor:pointer;transition:background .15s,opacity .15s}
.mb-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.mb-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.mb-btnPrimary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:#fff}
.mb-btnPrimary:hover{background:var(--dsw-alias-brand-primary);opacity:.9}
.mb-btnPrimary:disabled{opacity:.45;cursor:default}
.mb-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}
.mb-body{width:100%;max-width:1180px;margin:0 auto;padding:0 clamp(20px,4vw,48px) 56px}
.mb-banner{margin-bottom:12px;padding:8px 12px;border-radius:10px;font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.mb-bannerRow{display:flex;align-items:center;justify-content:space-between;gap:12px}
.mb-linkButton{padding:0;border:0;background:transparent;color:inherit;font:inherit;text-decoration:underline;cursor:pointer}
.mb-figure{margin:0 0 22px;padding:12px 8px 4px;border:.5px solid var(--dsw-alias-border-l1);border-radius:14px;background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 94%,var(--dsw-alias-brand-primary)),var(--dsw-alias-bg-layer-1))}
.mb-portrait{display:block;width:100%;height:auto}
.mb-chartTitle{fill:var(--dsw-alias-label-primary);font-size:12px;font-weight:500}
.mb-chartLabel{fill:var(--dsw-alias-label-secondary);font-size:11px}
.mb-chartTrack{fill:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent)}
.mb-chartDeep{fill:var(--dsw-alias-brand-primary)}
.mb-chartBar{fill:var(--dsw-alias-brand-primary);opacity:.55}
.mb-chartBarEmpty{fill:var(--dsw-alias-label-secondary);opacity:.18}
.mb-figureCaption{margin:6px 8px 8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.mb-columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;align-items:start}
@media (max-width:900px){.mb-columns{grid-template-columns:minmax(0,1fr)}}
.mb-column{padding:14px;border:.5px solid var(--dsw-alias-border-l1);border-radius:14px;background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 93%,var(--dsw-alias-brand-primary)),var(--dsw-alias-bg-layer-1));min-width:0}
.mb-columnDeep{border-top:2px solid var(--dsw-alias-brand-primary)}
.mb-columnShallow{border-top:2px solid color-mix(in srgb,var(--dsw-alias-label-secondary) 45%,transparent)}
.mb-columnHead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 10px}
.mb-columnTitle{margin:0;font-size:15px;font-weight:500;line-height:22px}
.mb-columnCount{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.mb-todayTag{margin-left:auto;padding:1px 8px;border-radius:9px;font-size:11px;line-height:18px;color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent)}
.mb-memory{padding:10px 0;border-top:1px solid color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent)}
.mb-memory:first-child{border-top:0;padding-top:0}
.mb-memoryTop{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.mb-topic{font-weight:500;font-size:13px;line-height:20px}
.mb-badge{padding:0 7px;border-radius:8px;font-size:11px;line-height:17px}
.mb-badgeDemoted{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent)}
.mb-badgePromoted{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent)}
.mb-memoryText{margin:3px 0 4px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.mb-meta{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:17px}
.mb-empty{margin:2px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.mb-section{margin-top:18px;padding:16px;border:.5px solid var(--dsw-alias-border-l1);border-radius:14px;background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 93%,var(--dsw-alias-brand-primary)),var(--dsw-alias-bg-layer-1))}
.mb-sectionHead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.mb-sectionHeadMain{display:flex;align-items:center;gap:8px;min-width:0}
.mb-sectionTitle{margin:0;font-size:15px;font-weight:500;line-height:22px}
.mb-sectionMeta{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.mb-memoirTitle{margin:0 0 8px;font-size:16px;font-weight:500;line-height:24px}
.mb-memoirHead{margin:14px 0 6px;font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-secondary)}
.mb-para{margin:6px 0;font-size:13px;line-height:21px}
.mb-list{margin:4px 0 4px 18px;padding:0;font-size:13px;line-height:21px}
.mb-list li{margin:2px 0}
.mb-quote{margin:8px 0;padding:6px 12px;border-left:2px solid var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-secondary);font-size:13px;line-height:21px}
.mb-hr{margin:14px 0 10px;border:0;border-top:1px solid var(--dsw-alias-border-l1)}
.mb-avatar{width:38px;height:38px;flex:none;border-radius:50%;object-fit:cover;border:1px solid var(--dsw-alias-border-l1);box-shadow:0 2px 10px -6px rgba(0,0,0,.6)}
.mb-columnArt{width:26px;height:26px;flex:none;border-radius:9px;object-fit:cover;border:1px solid var(--dsw-alias-border-l1)}
.mb-personaArt{width:24px;height:24px;flex:none;border-radius:50%;object-fit:cover;border:1px solid var(--dsw-alias-border-l1)}
.mb-memoirBanner{position:relative;height:100px;margin-bottom:14px;border-radius:10px;overflow:hidden;background-color:var(--dsw-alias-bg-layer-2);background-size:cover;background-position:center 32%}
.mb-memoirBanner:after{content:"";position:absolute;inset:0;background:linear-gradient(to bottom,rgba(0,0,0,0) 38%,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 88%,transparent))}
.mb-noteGrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;padding:14px;border-radius:12px;background:linear-gradient(180deg,color-mix(in srgb,#c9a06a 9%,transparent),transparent 85%)}
@media (max-width:1080px){.mb-noteGrid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:720px){.mb-noteGrid{grid-template-columns:minmax(0,1fr)}}
.mb-sticky{position:relative;display:flex;flex-direction:column;min-height:280px;padding:16px 16px 12px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,.12),0 12px 24px -16px rgba(0,0,0,.45);transform:rotate(var(--mb-tilt,0deg));transition:transform .18s ease,box-shadow .18s ease}
.mb-noteGrid>article:nth-child(2){--mb-tilt:.5deg}
.mb-noteGrid>article:nth-child(3){--mb-tilt:-.4deg}
.mb-sticky:hover{transform:rotate(0) translateY(-2px);box-shadow:0 2px 3px rgba(0,0,0,.14),0 16px 28px -16px rgba(0,0,0,.5)}
.mb-tape{position:absolute;top:-8px;left:50%;width:72px;height:16px;transform:translateX(-50%) rotate(-2.5deg);background:rgba(255,255,255,.55);border:1px solid rgba(0,0,0,.05);box-shadow:0 1px 2px rgba(0,0,0,.12)}
.mb-stickyHead{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding-bottom:6px;margin-bottom:8px;border-bottom:1px dashed rgba(0,0,0,.2)}
.mb-stickyDate{display:flex;align-items:baseline;gap:6px}
.mb-stickyDay{font-size:15px;font-weight:600;line-height:22px;letter-spacing:.2px}
.mb-stickyWeek{font-size:11px;opacity:.7}
.mb-stickyMeta{font-size:11px;line-height:16px;opacity:.65;text-align:right}
.mb-stickyBody{flex:1;min-height:0;max-height:340px;overflow:auto;font-size:12.5px;line-height:1.65}
.mb-sticky .mb-para,.mb-sticky .mb-list,.mb-sticky .mb-quote,.mb-sticky .mb-memoirHead,.mb-sticky .mb-memoirTitle{color:inherit}
.mb-sticky .mb-memoirHead{margin:10px 0 4px;color:color-mix(in srgb,currentColor 72%,transparent)}
.mb-sticky .mb-memoirTitle{margin:0 0 6px}
.mb-sticky .mb-quote{border-left-color:color-mix(in srgb,currentColor 40%,transparent);color:color-mix(in srgb,currentColor 78%,transparent)}
.mb-sticky .mb-hr{border-top-color:color-mix(in srgb,currentColor 22%,transparent);margin:10px 0 8px}
.mb-heartWrap{display:flex;flex-direction:column;align-items:center;gap:2px;margin-top:12px}
.mb-heartCaption{font-size:10px;line-height:14px;letter-spacing:.4px;opacity:.62}
.mb-heart{position:relative;width:224px;height:200px;display:flex;align-items:center;justify-content:center;background:linear-gradient(158deg,#ffe2ea 0%,#ffc3d3 48%,#ff9bb3 100%);color:#7d2338;filter:drop-shadow(0 8px 12px rgba(190,50,90,.16));clip-path:path("M112 196 C 52 152 8 118 8 74 C 8 38 37 14 69 14 C 90 14 105 27 112 43 C 119 27 134 14 155 14 C 187 14 216 38 216 74 C 216 118 172 152 112 196 Z")}
.mb-heartText{position:absolute;top:44px;left:30px;right:30px;bottom:76px;margin:0;overflow:auto;font-size:9.5px;line-height:1.5;text-align:center;overflow-wrap:anywhere;scrollbar-width:thin}
.mb-pager{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:10px;margin-top:16px}
.mb-pagerText{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.mb-personaView{margin:0;padding:12px 14px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 90%,transparent);font-family:inherit;font-size:13px;line-height:21px;overflow-wrap:anywhere;max-height:360px;overflow:auto}
.mb-personaView .mb-memoirTitle{margin:0 0 8px;font-size:15px;font-weight:600;line-height:23px}
.mb-personaView .mb-memoirHead{margin:12px 0 4px;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-secondary)}
.mb-personaView .mb-memoirHead:first-child{margin-top:0}
.mb-personaView .mb-list{margin:2px 0 6px 18px}
.mb-personaEdit{display:block;width:100%;min-height:280px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:21px;resize:vertical}
.mb-personaEdit:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.mb-personaActions{display:flex;align-items:center;gap:8px;margin-top:10px}
.mb-personaHint{margin:10px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.mb-loading{padding:40px 20px;border:1px dashed var(--dsw-alias-border-l1);border-radius:14px;color:var(--dsw-alias-label-secondary);text-align:center}
@media (prefers-reduced-motion:reduce){.mb-btn{transition:none}.mb-sticky{transition:none;transform:none}.mb-sticky:hover{transform:none}}
`

    /**
     * The memory page.
     * @param props - framework `t` seat plus the injected back-navigation callback.
     * @returns the panel element tree.
     */
    function MemoryBook(props) {
      const t = typeof props?.t === 'function' ? props.t : (key) => key
      const onBack = typeof props?.onBack === 'function' ? props.onBack : undefined

      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [attempt, setAttempt] = React.useState(0)
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [saveError, setSaveError] = React.useState(null)
      const [savedAt, setSavedAt] = React.useState(0)
      const [page, setPage] = React.useState(0)

      React.useEffect(() => {
        let alive = true
        const controller = new AbortController()
        const pull = async (quiet) => {
          try {
            const next = await loadState(quiet ? controller.signal : undefined)
            if (!alive) return
            setState(next)
            setError(null)
          } catch (failure) {
            if (!alive || controller.signal.aborted) return
            if (!quiet) setError(messageOf(failure))
          }
        }
        void pull(false)
        const timer = window.setInterval(() => {
          if (!document.hidden) void pull(true)
        }, 20000)
        return () => {
          alive = false
          controller.abort()
          window.clearInterval(timer)
        }
        // `state` is intentionally not a dependency: the poll must not restart on every fetch.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [attempt])

      const beginEdit = () => {
        setDraft(state?.persona?.text ?? '')
        setSaveError(null)
        setSavedAt(0)
        setEditing(true)
      }

      const cancelEdit = () => {
        setEditing(false)
        setDraft('')
        setSaveError(null)
      }

      const submitPersona = async () => {
        if (saving) return
        setSaving(true)
        setSaveError(null)
        try {
          const result = await savePersona(draft)
          setState((current) => (current === null ? current : { ...current, persona: { ...current.persona, text: result.text, updatedAt: result.updatedAt } }))
          setEditing(false)
          setSavedAt(Date.now())
        } catch (failure) {
          setSaveError(messageOf(failure))
        } finally {
          setSaving(false)
        }
      }

      const personaText = state?.persona?.text ?? ''
      const personaChanged = draft !== personaText
      const demotedIds = new Set((state?.demotedToday ?? []).map((memory) => memory.id))
      const promotedIds = new Set((state?.promotedToday ?? []).map((memory) => memory.id))

      const memoryRow = (memory) => {
        const parts = [fill(t('meta.mentions'), { count: memory.mentions })]
        parts.push(fill(t('meta.last'), { date: shortDate(memory.lastSeen) }))
        if (memory.firstSeen !== memory.lastSeen) parts.push(fill(t('meta.first'), { date: shortDate(memory.firstSeen) }))
        return h(
          'div',
          { key: memory.id, className: 'mb-memory' },
          h(
            'div',
            { className: 'mb-memoryTop' },
            h('span', { className: 'mb-topic' }, memory.topic),
            demotedIds.has(memory.id) ? h('span', { className: 'mb-badge mb-badgeDemoted' }, t('badge.demoted')) : null,
            promotedIds.has(memory.id) ? h('span', { className: 'mb-badge mb-badgePromoted' }, t('badge.promoted')) : null,
          ),
          h('p', { className: 'mb-memoryText' }, memory.text),
          h('div', { className: 'mb-meta' }, parts.join(' · ')),
        )
      }

      const column = (kind, memories) => {
        const deep = kind === 'deep'
        return h(
          'section',
          { className: deep ? 'mb-column mb-columnDeep' : 'mb-column mb-columnShallow' },
          h(
            'div',
            { className: 'mb-columnHead' },
            h(Art, { name: deep ? 'deep.webp' : 'shallow.webp', className: 'mb-columnArt' }),
            h('h2', { className: 'mb-columnTitle' }, t(deep ? 'column.deep' : 'column.shallow')),
            h('span', { className: 'mb-columnCount' }, String(memories.length)),
            !deep && demotedIds.size > 0
              ? h('span', { className: 'mb-todayTag' }, fill(t('column.todayDemoted'), { count: demotedIds.size }))
              : null,
          ),
          memories.length === 0
            ? h('p', { className: 'mb-empty' }, t(deep ? 'empty.deep' : 'empty.shallow'))
            : memories.map(memoryRow),
        )
      }

      const body = () => {
        if (state === null) {
          return h(
            'div',
            { className: 'mb-loading' },
            error === null ? t('loading') : fill(t('error.load'), { message: error }),
            error === null
              ? null
              : h(
                  'div',
                  { style: { marginTop: '10px' } },
                  h('button', { type: 'button', className: 'mb-btn', onClick: () => setAttempt((value) => value + 1) }, t('retry')),
                ),
          )
        }
        const portrait = h(MemoryPortrait, {
          stats: state.stats,
          activity: state.activity,
          labelDeep: t('chart.deep'),
          labelShallow: t('chart.shallow'),
          labelRecent: t('chart.recent'),
        })
        const notes = Array.isArray(state.memoirs) && state.memoirs.length > 0 ? state.memoirs : state.memoir ? [{ ...state.memoir }] : []
        const totalPages = Math.max(1, Math.ceil(notes.length / PAGE_SIZE))
        const currentPage = Math.min(page, totalPages - 1)
        const pageNotes = notes.slice(currentPage * PAGE_SIZE, currentPage * PAGE_SIZE + PAGE_SIZE)
        return [
          h(
            'figure',
            { key: 'figure', className: 'mb-figure' },
            portrait,
            h(
              'figcaption',
              { className: 'mb-figureCaption' },
              `${fill(t('stats.mentions'), { count: state.stats.mentions })} · ${fill(t('stats.sessions'), { count: state.stats.sessions })}`,
            ),
          ),
          h('div', { key: 'columns', className: 'mb-columns' }, column('deep', state.memories.deep), column('shallow', state.memories.shallow)),
          h(
            'section',
            { key: 'memoir', className: 'mb-section mb-memoir' },
            h(
              'div',
              { className: 'mb-sectionHead' },
              h('h2', { className: 'mb-sectionTitle' }, t('memoir.title')),
              h(
                'span',
                { className: 'mb-sectionMeta' },
                `${fill(t('memoir.total'), { count: notes.length })} · ${fill(t('memoir.page'), { page: currentPage + 1, total: totalPages })}`,
              ),
            ),
            h('div', {
              className: 'mb-memoirBanner',
              style: { backgroundImage: `url(${ASSET_BASE}desk2.webp)` },
              'aria-hidden': true,
            }),
            h(
              'div',
              { className: 'mb-noteGrid' },
              pageNotes.map((note) => {
                const parts = dateParts(note.date)
                const paper = paperOf(note.date)
                return h(
                  'article',
                  {
                    key: note.date,
                    className: 'mb-sticky',
                    style: { background: paper.bg, color: paper.ink },
                    'aria-label': `${parts.day} ${parts.week}`,
                  },
                  h('span', { className: 'mb-tape', 'aria-hidden': true }),
                  h(
                    'header',
                    { className: 'mb-stickyHead' },
                    h(
                      'div',
                      { className: 'mb-stickyDate' },
                      h('span', { className: 'mb-stickyDay' }, parts.day),
                      h('span', { className: 'mb-stickyWeek' }, parts.week),
                    ),
                    h(
                      'span',
                      { className: 'mb-stickyMeta' },
                      fill(t('memoir.noteMeta'), { sessions: note.sessions ?? 0, notes: note.notes ?? 0 }),
                    ),
                  ),
                  h('div', { className: 'mb-stickyBody' }, memoirBlocks(note.text)),
                  note.heart === undefined || note.heart === null
                    ? null
                    : h(
                        'div',
                        { className: 'mb-heartWrap' },
                        h('span', { className: 'mb-heartCaption' }, t('heart.caption')),
                        h(
                          'div',
                          { className: 'mb-heart', title: note.heart.text },
                          h('p', { className: 'mb-heartText' }, note.heart.text),
                        ),
                      ),
                )
              }),
            ),
            h(
              'div',
              { className: 'mb-pager' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'mb-btn',
                  disabled: currentPage === 0,
                  onClick: () => setPage(Math.max(0, currentPage - 1)),
                },
                t('memoir.prev'),
              ),
              h('span', { className: 'mb-pagerText' }, fill(t('memoir.page'), { page: currentPage + 1, total: totalPages })),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mb-btn',
                  disabled: currentPage >= totalPages - 1,
                  onClick: () => setPage(Math.min(totalPages - 1, currentPage + 1)),
                },
                t('memoir.next'),
              ),
              currentPage === 0 ? null : h('button', { type: 'button', className: 'mb-btn', onClick: () => setPage(0) }, t('memoir.today')),
            ),
          ),
          h(
            'section',
            { key: 'persona', className: 'mb-section' },
            h(
              'div',
              { className: 'mb-sectionHead' },
              h(
                'div',
                { className: 'mb-sectionHeadMain' },
                h(Art, { name: 'mascot2.webp', className: 'mb-personaArt' }),
                h('h2', { className: 'mb-sectionTitle' }, t('persona.title')),
              ),
              editing ? null : h('button', { type: 'button', className: 'mb-btn', onClick: beginEdit }, t('persona.edit')),
            ),
            editing
              ? h(
                  'div',
                  null,
                  h('textarea', {
                    className: 'mb-personaEdit',
                    value: draft,
                    'aria-label': t('persona.title'),
                    placeholder: t('persona.placeholder'),
                    onChange: (event) => setDraft(event.target.value),
                  }),
                  saveError === null
                    ? null
                    : h('div', { className: 'mb-banner', role: 'alert' }, fill(t('error.save'), { message: saveError })),
                  h(
                    'div',
                    { className: 'mb-personaActions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'mb-btn mb-btnPrimary',
                        disabled: saving || draft.trim() === '' || !personaChanged,
                        onClick: submitPersona,
                      },
                      saving ? t('persona.saving') : t('persona.save'),
                    ),
                    h('button', { type: 'button', className: 'mb-btn', onClick: cancelEdit }, t('persona.cancel')),
                  ),
                )
              : h('div', { className: 'mb-personaView' }, memoirBlocks(personaText)),
            savedAt === 0 ? null : h('p', { className: 'mb-personaHint' }, t('persona.saved')),
            h('p', { className: 'mb-personaHint' }, t('persona.hint')),
            h(
              'p',
              { className: 'mb-personaHint' },
              fill(t('persona.path'), { path: state.persona?.displayPath ?? state.persona?.path ?? '' }),
            ),
          ),
        ]
      }

      const content = body()

      return h(
        'section',
        { className: 'mb-page', 'aria-label': t('title') },
        h('style', { key: 'mb-style' }, CSS),
        h(
          'header',
          { className: 'mb-header' },
          h(
            'div',
            { className: 'mb-heading' },
            h(Art, { name: 'mascot2.webp', className: 'mb-avatar' }),
            h('h1', { className: 'mb-title' }, t('title')),
            h(
              'span',
              { className: 'mb-sub' },
              state === null ? '' : fill(t('stats.deepShallow'), { deep: state.stats.deep, shallow: state.stats.shallow }),
            ),
          ),
          h(
            'div',
            { className: 'mb-headerRight' },
            h(Art, { name: 'desk2.webp', className: 'mb-headerThumb' }),
            h(
              'div',
              { className: 'mb-tools' },
              h('button', { type: 'button', className: 'mb-btn', onClick: () => setAttempt((value) => value + 1) }, t('refresh')),
              onBack === undefined ? null : h('button', { type: 'button', className: 'mb-btn', onClick: onBack }, t('back')),
            ),
          ),
        ),
        h(
          'div',
          { className: 'mb-scroll' },
          h(
            'div',
            { className: 'mb-body' },
            error !== null && state !== null
              ? h(
                  'div',
                  { className: 'mb-banner', role: 'alert' },
                  h(
                    'div',
                    { className: 'mb-bannerRow' },
                    h('span', null, fill(t('error.load'), { message: error })),
                    h('button', { type: 'button', className: 'mb-linkButton', onClick: () => setAttempt((value) => value + 1) }, t('retry')),
                  ),
                )
              : null,
            ...(Array.isArray(content) ? content : [content]),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)

        ctx.effect(() => {
          const offZh = ctx.locale.register(NS, 'zh', {
            title: '记忆册',
            panel: '记忆册',
            back: '返回对话',
            refresh: '刷新',
            loading: '正在读取记忆…',
            retry: '重试',
            'error.load': '读取失败：{message}',
            'error.save': '保存人设失败：{message}',
            'chart.deep': '深度记忆',
            'chart.shallow': '浅度记忆',
            'chart.recent': '近 14 天被提起的次数',
            'stats.deepShallow': '{deep} 条深记忆 · {shallow} 条浅记忆',
            'stats.mentions': '累计提及 {count} 次',
            'stats.sessions': '{count} 段对话',
            'column.deep': '深度记忆',
            'column.shallow': '浅度记忆',
            'column.todayDemoted': '今天变淡 {count} 条',
            'badge.demoted': '今天变淡',
            'badge.promoted': '今天升深',
            'meta.mentions': '提到 {count} 次',
            'meta.last': '最近 {date}',
            'meta.first': '首次 {date}',
            'empty.deep': '还没有反复提起过的事。',
            'empty.shallow': '还没有轻轻记下的事。',
            'memoir.title': '回忆录',
            'memoir.total': '共 {count} 张便签',
            'memoir.page': '第 {page} / {total} 页',
            'memoir.prev': '上一页',
            'memoir.next': '下一页',
            'memoir.today': '回到今天',
            'memoir.noteMeta': '{sessions} 段对话 · {notes} 条记忆',
            'memoir.empty': '今天还没留下什么，等我们聊过再看。',
            'heart.caption': '♥ 今天的心里话',
            'persona.title': '人设',
            'persona.edit': '编辑',
            'persona.save': '保存',
            'persona.saving': '保存中…',
            'persona.cancel': '取消',
            'persona.saved': '已保存，下一轮对话就按新的人设来。',
            'persona.hint': '这是给我的人设文本，改完立刻生效；也可以直接告诉我怎么改。',
            'persona.path': '文件：{path}',
            'persona.placeholder': '写下你希望我是什么样子…',
          })
          const offEn = ctx.locale.register(NS, 'en', {
            title: 'Memory book',
            panel: 'Memory book',
            back: 'Back to chat',
            refresh: 'Refresh',
            loading: 'Loading memories…',
            retry: 'Retry',
            'error.load': 'Could not load: {message}',
            'error.save': 'Could not save the persona: {message}',
            'chart.deep': 'Deep',
            'chart.shallow': 'Shallow',
            'chart.recent': 'Mentions in the last 14 days',
            'stats.deepShallow': '{deep} deep · {shallow} shallow',
            'stats.mentions': '{count} mentions',
            'stats.sessions': '{count} sessions',
            'column.deep': 'Deep memory',
            'column.shallow': 'Shallow memory',
            'column.todayDemoted': '{count} faded today',
            'badge.demoted': 'Faded today',
            'badge.promoted': 'Promoted today',
            'meta.mentions': 'mentioned {count}×',
            'meta.last': 'last {date}',
            'meta.first': 'first {date}',
            'empty.deep': 'Nothing has come up repeatedly yet.',
            'empty.shallow': 'Nothing noted lightly yet.',
            'memoir.title': 'Memoirs',
            'memoir.total': '{count} notes',
            'memoir.page': 'Page {page} of {total}',
            'memoir.prev': 'Previous',
            'memoir.next': 'Next',
            'memoir.today': 'Back to today',
            'memoir.noteMeta': '{sessions} sessions · {notes} memories',
            'memoir.empty': 'Nothing recorded yet today.',
            'heart.caption': '♥ A note from me',
            'persona.title': 'Persona',
            'persona.edit': 'Edit',
            'persona.save': 'Save',
            'persona.saving': 'Saving…',
            'persona.cancel': 'Cancel',
            'persona.saved': 'Saved — the next turn uses the new persona.',
            'persona.hint': 'This is my persona; edits apply immediately. You can also just tell me how to change it.',
            'persona.path': 'File: {path}',
            'persona.placeholder': 'Describe how I should be…',
          })
          return () => {
            offZh()
            offEn()
          }
        }, 'memory-book: locale dictionaries')

        const onBack = () => {
          ctx.layout.selectPanel(null)
        }

        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ onBack }) }, MemoryBook),
        )

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, locale: NS, label: () => t('panel') }, PanelIcon),
        )
      },
    }
  },
})
