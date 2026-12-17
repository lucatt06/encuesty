/* Pestaña "Campañas": se usa en Mi empresa y en el admin. Recibe los datos de /campanas y los dibuja. */
(function () {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const day = d => d ? new Date(d).toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const time = d => d ? new Date(d).toLocaleTimeString('es', { hour: 'numeric', minute: '2-digit' }) : '';
  const css = `
.cp-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:6px}
.cp-upd{font-size:13px;color:var(--muted,#6a7287)}
.cp-camp{border:1px solid var(--line,#e4e2da);border-radius:18px;margin:10px 0;background:#fff;overflow:hidden}
.cp-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 16px;cursor:pointer;width:100%;background:#fff;border:0;border-radius:0;text-align:left;font:inherit;color:inherit}
.cp-head:hover{background:#faf9f5}
.cp-name{font-weight:700;font-size:16px}
.cp-sub{font-size:13px;color:var(--muted,#6a7287);margin-top:2px}
.cp-total{font-weight:800;font-size:22px;line-height:1;text-align:right;white-space:nowrap}
.cp-total small{display:block;font-size:11px;font-weight:500;color:var(--muted,#6a7287)}
.cp-chips{display:flex;flex-wrap:wrap;gap:6px;padding:0 16px 12px}
.cp-chip{font-size:12px;border-radius:99px;padding:3px 10px;background:#f1f0eb;color:#3b4157;border:1px solid transparent;cursor:pointer;font-weight:500}
.cp-chip.on{background:var(--navy,#0e1742);color:#fff}
.cp-chip b{font-weight:700}
.cp-body{border-top:1px solid var(--line,#e4e2da);padding:10px 16px 14px}
.cp-tools{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.cp-tools input{flex:1 1 200px;min-width:150px;padding:8px 12px;border:1px solid var(--line,#e4e2da);border-radius:12px;font:inherit;font-size:14px}
.cp-table{width:100%;border-collapse:collapse;font-size:14px}
.cp-table th{text-align:left;font-size:12px;color:var(--muted,#6a7287);font-weight:600;padding:6px 8px;border-bottom:1px solid var(--line,#e4e2da)}
.cp-table td{padding:9px 8px;border-bottom:1px solid #f0eee8;vertical-align:top}
.cp-table tr:last-child td{border-bottom:0}
.cp-table a{color:var(--brand,#e93b74);font-weight:600;text-decoration:none}
.cp-table a:hover{text-decoration:underline}
.cp-st{display:inline-block;font-size:12px;font-weight:600;border-radius:99px;padding:2px 10px;background:#e9edf8;color:#26346e;white-space:nowrap}
.cp-st.other{background:#f1f0eb;color:#5b6170}
.cp-st.won{background:#dcf3e3;color:#16a34a}.cp-st.lost{background:#fde2e2;color:#b42318}
.cp-empty{padding:18px;text-align:center;color:var(--muted,#6a7287)}
.cp-more{margin-top:8px}
@media(max-width:620px){.cp-table thead{display:none}.cp-table,.cp-table tbody,.cp-table tr,.cp-table td{display:block;width:100%}
 .cp-table tr{border-bottom:1px solid #f0eee8;padding:8px 0}.cp-table td{border:0;padding:2px 0}.cp-table td[data-l]::before{content:attr(data-l) ': ';color:var(--muted,#6a7287);font-size:12px}}`;
  function stCls(l) { return l.cold ? 'other' : l.status === 'won' ? 'won' : (l.status === 'lost' || l.status === 'abandoned') ? 'lost' : l.pipeline ? 'other' : ''; }
  function stTxt(l) {
    const extra = l.status === 'won' ? ' · Ganada' : l.status === 'lost' ? ' · Perdida' : l.status === 'abandoned' ? ' · Abandonada' : '';
    return (l.pipeline ? l.pipeline + (l.stage ? ' · ' + l.stage : '') : (l.stage || 'Sin etapa')) + extra;
  }
  const keyOf = l => l.pipeline ? l.pipeline : (l.stage || 'Sin etapa');
  // estado de la vista (qué campaña está abierta y sus filtros), por contenedor
  const views = new WeakMap();
  window.renderCampanas = function (el, d, opts = {}) {
    if (!document.getElementById('cp-css')) { const s = document.createElement('style'); s.id = 'cp-css'; s.textContent = css; document.head.appendChild(s); }
    const v = views.get(el) || { open: null, stage: {}, q: {}, show: {} }; views.set(el, v);
    const top = `<div class="cp-top"><div><h2 style="margin:0">Campañas</h2><div class="cp-upd">Cada cliente queda registrado para siempre en la campaña por la que llegó; solo cambia su etapa en el Embudo de Ventas («No potencial» = ya no está en el embudo).${d && d.at ? ' Actualizado ' + esc(time(d.at)) + '.' : ''}</div></div><button class="sm" data-cp-refresh>Actualizar</button></div>`;
    if (!d) { el.innerHTML = top + '<div class="cp-empty">Cargando campañas…</div>'; return bind(); }
    if (d.connected === false) { el.innerHTML = top + '<div class="cp-empty">Tu cuenta todavía no está conectada con GHL. Cuando lo esté, aquí verás tus campañas.</div>'; return bind(); }
    const warn = d.error ? `<div class="banner warn" style="margin:8px 0">⚠️ <span>${esc(d.error)}</span></div>` : '';
    const usersWarn = d.usersOk === false && opts.admin ? '<div class="banner warn" style="margin:8px 0">⚠️ <span>El token no puede leer los usuarios de GHL, así que no se ve a quién está asignado cada lead.</span></div>' : '';
    if (!d.campaigns.length) { el.innerHTML = top + warn + usersWarn + `<div class="cp-empty">${d.error ? '' : 'Todavía no hay oportunidades con campaña (source) en tu embudo de ventas.'}</div>`; return bind(); }
    const order = k => { const i = (d.stages || []).indexOf(k); return i < 0 ? 900 : i; };
    el.innerHTML = top + warn + usersWarn + d.campaigns.map(c => {
      const open = v.open === c.key, stSel = v.stage[c.key] || '', q = (v.q[c.key] || '').toLowerCase();
      const chips = Object.entries(c.counts).sort((a, b) => order(a[0]) - order(b[0]) || b[1] - a[1])
        .map(([k, n]) => `<button type="button" class="cp-chip ${open && stSel === k ? 'on' : ''}" data-cp-stage="${esc(c.key)}" data-st="${esc(k)}">${esc(k)} <b>${n}</b></button>`).join('');
      let body = '';
      if (open) {
        const leads = c.leads.filter(l => (!stSel || keyOf(l) === stSel) && (!q || (l.name + ' ' + l.assigned).toLowerCase().includes(q)));
        const lim = v.show[c.key] || 50, shown = leads.slice(0, lim);
        const link = l => d.locationId && l.contactId ? `<a href="https://app.gohighlevel.com/v2/location/${encodeURIComponent(d.locationId)}/contacts/detail/${encodeURIComponent(l.contactId)}" target="_blank" rel="noopener">${esc(l.name)}</a>` : esc(l.name);
        body = `<div class="cp-body"><div class="cp-tools"><input type="search" placeholder="Buscar por nombre o asesor" value="${esc(v.q[c.key] || '')}" data-cp-q="${esc(c.key)}" aria-label="Buscar en esta campaña">${stSel ? `<button type="button" class="sm" data-cp-stage="${esc(c.key)}" data-st="">Ver todas las etapas</button>` : ''}</div>
          ${shown.length ? `<table class="cp-table"><thead><tr><th>Cliente</th><th>Asignado a</th><th>Llegó</th><th>Estado</th></tr></thead><tbody>${shown.map(l => `<tr><td>${link(l)}</td><td data-l="Asignado a">${esc(l.assigned || 'Sin asignar')}</td><td data-l="Llegó">${esc(day(l.createdAt))} <span class="cp-upd">${esc(time(l.createdAt))}</span></td><td><span class="cp-st ${stCls(l)}">${esc(stTxt(l))}</span></td></tr>`).join('')}</tbody></table>` : '<div class="cp-empty">No hay clientes con ese filtro.</div>'}
          ${leads.length > lim ? `<button type="button" class="sm cp-more" data-cp-more="${esc(c.key)}">Ver ${Math.min(50, leads.length - lim)} más (${leads.length - lim} restantes)</button>` : ''}</div>`;
      }
      return `<div class="cp-camp"><button type="button" class="cp-head" data-cp-open="${esc(c.key)}" aria-expanded="${open}"><div><div class="cp-name">${esc(c.name)}</div><div class="cp-sub">Último cliente: ${esc(day(c.last))} · ${open ? 'Ocultar clientes ▲' : 'Ver clientes ▼'}</div></div><div class="cp-total">${c.total}<small>${c.total === 1 ? 'cliente' : 'clientes'}</small></div></button><div class="cp-chips">${chips}</div>${body}</div>`;
    }).join('');
    bind();
    function bind() {
      el.querySelector('[data-cp-refresh]')?.addEventListener('click', () => opts.onRefresh && opts.onRefresh());
      el.querySelectorAll('[data-cp-open]').forEach(b => b.onclick = () => { v.open = v.open === b.dataset.cpOpen ? null : b.dataset.cpOpen; window.renderCampanas(el, d, opts); });
      el.querySelectorAll('[data-cp-stage]').forEach(b => b.onclick = () => { const k = b.dataset.cpStage; v.open = k; v.stage[k] = v.stage[k] === b.dataset.st ? '' : b.dataset.st; v.show[k] = 50; window.renderCampanas(el, d, opts); });
      el.querySelectorAll('[data-cp-more]').forEach(b => b.onclick = () => { const k = b.dataset.cpMore; v.show[k] = (v.show[k] || 50) + 50; window.renderCampanas(el, d, opts); });
      el.querySelectorAll('[data-cp-q]').forEach(i => i.oninput = () => { const k = i.dataset.cpQ, pos = i.selectionStart; v.q[k] = i.value; v.show[k] = 50; window.renderCampanas(el, d, opts); const n = el.querySelector(`[data-cp-q="${CSS.escape(k)}"]`); if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch {} } });
    }
  };
})();
