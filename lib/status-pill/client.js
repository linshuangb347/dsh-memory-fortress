/**
 * memory-status-pill — client half
 * Uses ctx.inject(['slots']) to wait for the slots service.
 * Status from settingsScope, defaults to green.
 */
window.__ModuleLoader__.load({
  id: 'memory-status-pill',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var React = require('react')

    var NS = 'memory-status-pill'
    var COLORS = { green: '#2ecc71', yellow: '#f0a020', red: '#e74c3c', gray: '#999' }

    exports.apply = function (ctx) {
      var scopeRef = { current: null }

      // Wait for settingsScope (status data from host)
      if (typeof ctx.inject === 'function') {
        ctx.inject(['settingsScope'], function (settingsCtx) {
          var binder = settingsCtx === null ? null : settingsCtx.get('settingsScope')
          if (binder === undefined || binder === null || typeof binder.bind !== 'function') return
          scopeRef.current = binder.bind({ namespace: NS })
        })
      }

      // Wait for slots service, then register the pill
      if (typeof ctx.inject === 'function') {
        ctx.inject(['slots'], function (slotsCtx) {
          var slots = slotsCtx === null ? null : slotsCtx.get('slots')
          if (slots === undefined || slots === null) return

          slots.inject('conversation.input.left', function () {
            return slots.register(
              { name: 'conversation.input.left', id: 'memory-status-pill', order: 200, label: '\u8BB0\u5FC6\u72B6\u6001' },
              function () {
                var stateHook = React.useState(null)
                var state = stateHook[0]
                var setState = stateHook[1]

                React.useEffect(function () {
                  var read = function () {
                    var s = scopeRef.current
                    if (s === null || typeof s.get !== 'function') return
                    try { setState(JSON.parse(s.get().statusJson || '{}')) } catch (e) {}
                  }
                  read()
                  var timer = setInterval(read, 3000)
                  return function () { clearInterval(timer) }
                }, [])

                var color = '#2ecc71'
                var text = '\uD83E\uDDE0 \u8BB0\u5FC6'
                var title = '\u8BB0\u5FC6\u7CFB\u7EDF'
                if (state !== null && typeof state === 'object') {
                  var pill = state.pill || 'green'
                  color = COLORS[pill] || '#2ecc71'
                  if (state.label) text = state.label
                  if (state.detail) title = state.detail
                }

                return React.createElement('span', {
                  title: title,
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '0 8px',
                    height: '28px',
                    borderRadius: '999px',
                    fontSize: '11px',
                    color: 'var(--dsw-alias-label-secondary,#999)',
                    border: '1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2,#ccc))',
                    cursor: 'pointer',
                    userSelect: 'none',
                    whiteSpace: 'nowrap',
                    flex: 'none'
                  }
                },
                  React.createElement('span', {
                    style: { width: '7px', height: '7px', borderRadius: '50%', background: color, flex: 'none' }
                  }),
                  React.createElement('span', null, text)
                )
              }
            )
          })
        })
      }
    }

    return exports
  }
})