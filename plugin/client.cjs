/**
 * openwiki-webgui — web client half for DeepSeek Harness.
 *
 * Registers a built-in left-sidebar entry "OpenWiki" plus its main panel.
 * The panel embeds the same-origin workbench route `/openwiki/?embed=1`
 * (served by plugin/index.js through the DSH web server), with quick actions
 * to refresh the frame or open it in a full browser tab.
 *
 * Loaded by the DSH web client through `window.__ModuleLoader__`; only
 * `require('react')` is used, so no bundler or runtime dependency is needed.
 */
window.__ModuleLoader__.load({
  id: 'openwiki-webgui',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement

    // Must match the plugin host route (plugin/index.js, default `/openwiki`).
    const ROUTE = '/openwiki'
    const TITLE = 'OpenWiki'

    /** Sidebar entry glyph: an open book. */
    function Icon_sidebar() {
      return h(
        'svg',
        {
          width: 18,
          height: 18,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { flex: 'none', display: 'block' },
          'aria-hidden': 'true',
        },
        h('path', { d: 'M4 5.5c2.8-.6 5.5-.2 8 1.3 2.5-1.5 5.2-1.9 8-1.3v13c-2.8-.6-5.5-.2-8 1.3-2.5-1.5-5.2-1.9-8-1.3z' }),
        h('path', { d: 'M12 6.8v14' }),
      )
    }

    const actionStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      padding: '2px 8px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-border, rgba(128, 128, 128, 0.28))',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: '12px',
      lineHeight: '18px',
      textDecoration: 'none',
      whiteSpace: 'nowrap',
    }

    /** Main slot panel: a compact header + the embedded OpenWiki workbench. */
    function OpenWikiPanel() {
      const [frameKey, setFrameKey] = React.useState(0)
      const [externalUrl, setExternalUrl] = React.useState('')
      const src = ROUTE + '/?embed=1'

      // The same-origin route is gated by the DSH host token, so a plain
      // browser tab cannot open it. The plugin also serves the identical
      // workbench on its own loopback port; prefer that URL for "open in
      // browser". When it is unavailable (listen: false), fall back to the
      // same-origin URL.
      React.useEffect(function () {
        var aborted = false
        fetch(ROUTE + '/api/health')
          .then(function (res) { return res.ok ? res.json() : null })
          .then(function (info) {
            if (!aborted && info && info.ok && info.url && info.port && info.basePath) {
              setExternalUrl(info.url + info.basePath + '/')
            }
          })
          .catch(function () {})
        return function () { aborted = true }
      }, [])

      return h(
        'div',
        {
          className: 'openwiki-webgui-panel',
          style: { position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, width: '100%' },
        },
        h(
          'div',
          {
            style: {
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              padding: '6px 10px',
              borderBottom: '1px solid var(--dsw-border, rgba(128, 128, 128, 0.2))',
              fontSize: '12px',
            },
          },
          h('span', { style: { fontWeight: 600, opacity: 0.85 } }, TITLE),
          h(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            h(
              'button',
              {
                type: 'button',
                title: '刷新 OpenWiki 面板',
                style: actionStyle,
                onClick: function () {
                  setFrameKey(function (value) {
                    return value + 1
                  })
                },
              },
              '刷新',
            ),
            h(
              'a',
              {
                href: externalUrl || src,
                target: '_blank',
                rel: 'noopener noreferrer',
                title: externalUrl
                  ? '在系统浏览器中打开独立工作台（' + externalUrl + '，无需 DSH 登录）'
                  : '在新标签页中打开完整工作台',
                style: actionStyle,
              },
              '浏览器打开 ↗',
            ),
          ),
        ),
        h('iframe', {
          key: frameKey,
          src: src,
          title: 'OpenWiki WebGUI',
          style: { flex: '1', width: '100%', height: '100%', border: 0, minHeight: 0, background: 'transparent' },
          allow: 'clipboard-write',
        }),
      )
    }

    exports.name = 'openwiki-webgui'
    exports.inject = ['slots']

    exports.apply = function apply(ctx) {
      const slots = ctx.slots
      if (!slots) return
      ctx.effect(function () {
        return slots.inject('main', function () {
          return slots.register({ name: 'main', key: 'openwiki-webgui' }, OpenWikiPanel)
        })
      }, 'openwiki-webgui: workbench panel')
      ctx.effect(function () {
        return slots.inject('sidebar.panellist', function () {
          return slots.register(
            {
              name: 'sidebar.panellist',
              id: 'openwiki-webgui',
              order: 62,
              label: function () {
                return TITLE
              },
            },
            Icon_sidebar,
          )
        })
      }, 'openwiki-webgui: sidebar entry')
    }

    // Exported for the package self-tests.
    Object.assign(exports, { OpenWikiPanel, Icon_sidebar, ROUTE, TITLE })

    return module.exports
  },
})
