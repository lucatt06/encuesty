/* Perfil del cliente, preguntas y respuestas, y sincronización con la base de conocimientos de GHL */
const crypto = require('crypto');
const util = require('util');
const CURSO = require('./public/curso.js');

module.exports = function (ctx) {
  const { app, pool, readToken, makeToken, cookies, setCookie, validEmail, baseUrl, esc, adminAuth, s3Delete, rateLimit, SECRET, PUB, fileUrl } = ctx;
  const path = require('path');
  const GHL_BASE = process.env.GHL_BASE_URL || 'https://services.leadconnectorhq.com';
  const DEBOUNCE_MS = Number(process.env.KB_DEBOUNCE_MS || 60000);
  const WORKER_MS = Number(process.env.KB_WORKER_MS || 30000);
  const VIRTUAL = '__proyectos', PROFILE_SLUG = '__perfil', PROFILE_QID = 'perfil_proyectos';
  const FAQ_MAX = 1000;
  const virtualSchema = { items: [{ kind: 'question', type: 'project', id: 'proyectos', label: 'Proyectos', required: false, first_tag: '' }] };

  /* ---------- cifrado de tokens de GHL ---------- */
  const KEY = crypto.createHash('sha256').update('ghl-token:' + (process.env.ENCRYPTION_KEY || SECRET)).digest();
  const enc = (t) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const e = Buffer.concat([c.update(t, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), e]).toString('base64url'); };
  const dec = (s) => { const b = Buffer.from(s, 'base64url'); const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };

  let lastBase = '';
  const setBase = (b) => { if (!lastBase && b) lastBase = b; };
  const publicBase = () => (process.env.APP_URL || '').replace(/\/$/, '') || lastBase;

  /* ---------- esquema ---------- */
  let profileSurveyId = null;
  async function init() {
    await pool.query(`
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS company TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS ghl_token_enc TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS ghl_location_id TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS ghl_kb_id TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS kb_token TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS kb_dirty_at TIMESTAMPTZ;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS kb_synced_at TIMESTAMPTZ;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS kb_error TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS kb_docs BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS agent_key TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS camp_hidden TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS biz_type TEXT NOT NULL DEFAULT 'inmobiliaria';
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS camp_synced_at TIMESTAMPTZ;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS camp_error TEXT;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS camp_meta TEXT;
      CREATE TABLE IF NOT EXISTS camp_leads (
        id SERIAL PRIMARY KEY,
        client_id INT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        campaign_key TEXT NOT NULL,
        campaign_name TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        opp_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        assigned_id TEXT NOT NULL DEFAULT '',
        assigned_name TEXT NOT NULL DEFAULT '',
        arrived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        stage TEXT NOT NULL DEFAULT '',
        stage_pos INT NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        potential BOOLEAN NOT NULL DEFAULT true,
        checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (client_id, campaign_key, contact_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS clients_agent_key_idx ON clients (agent_key) WHERE agent_key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS client_members (
        id SERIAL PRIMARY KEY,
        client_id INT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS client_members_email_idx ON client_members (lower(email));
      CREATE TABLE IF NOT EXISTS agent_calls (
        id SERIAL PRIMARY KEY,
        client_id INT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        contact_id TEXT,
        asked TEXT,
        project TEXT,
        estado TEXT,
        ok BOOLEAN,
        resp JSONB,
        ms INT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS agent_calls_client_idx ON agent_calls (client_id, id DESC);
      ALTER TABLE agent_calls ADD COLUMN IF NOT EXISTS contact_name TEXT;
      ALTER TABLE agent_calls ADD COLUMN IF NOT EXISTS raw TEXT;
      ALTER TABLE agent_calls ADD COLUMN IF NOT EXISTS tag TEXT;
      CREATE TABLE IF NOT EXISTS agent_sends (
        id SERIAL PRIMARY KEY,
        client_id INT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL,
        file_id INT,
        code TEXT,
        description TEXT,
        channel TEXT,
        status TEXT NOT NULL DEFAULT 'pendiente',
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE agent_sends ADD COLUMN IF NOT EXISTS contact_name TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS clients_kb_token_idx ON clients (kb_token) WHERE kb_token IS NOT NULL;
      CREATE TABLE IF NOT EXISTS client_faqs (
        id SERIAL PRIMARY KEY,
        client_id INT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        ghl_faq_id TEXT,
        sync_state TEXT NOT NULL DEFAULT 'local',
        sync_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    profileSurveyId = await ensureProfileSurvey();
    if (process.env.GHL_SYNC !== 'off') setInterval(workerTick, WORKER_MS).unref();
    if (process.env.CAMP_SYNC !== 'off') setInterval(() => campTick().catch((e) => console.error('[campañas] tick', e.message)), CAMP_MS).unref();
  }
  async function ensureProfileSurvey() {
    const { rows } = await pool.query('SELECT id FROM surveys WHERE slug=$1', [PROFILE_SLUG]);
    if (rows[0]) return rows[0].id;
    const r = await pool.query('INSERT INTO surveys (slug,title,schema,published) VALUES ($1,$2,$3,false) RETURNING id',
      [PROFILE_SLUG, 'Perfil del cliente (proyectos añadidos desde el perfil)', { items: [{ kind: 'question', type: 'project', id: PROFILE_QID, label: 'Proyectos', required: false, first_tag: '' }] }]);
    return r.rows[0].id;
  }
  async function profileResponse(clientId) {
    return (await pool.query(`INSERT INTO responses (survey_id, client_id) VALUES ($1,$2)
      ON CONFLICT (survey_id, client_id) DO UPDATE SET survey_id=EXCLUDED.survey_id RETURNING *`, [profileSurveyId, clientId])).rows[0];
  }

  /* ---------- proyectos del cliente (agregados de todas sus respuestas) ---------- */
  const T = (v) => String(v ?? '').trim();
  const typeTxt = (t) => (T(t) === 'Ambos' ? 'Villas, Apartamentos' : T(t));
  const isBlank = (p) => !(T(p.name) || T(p.duration) || T(p.audience) || T(p.syllabus) || T(p.location) || T(p.type) || T(p.delivery) || T(p.payment) || T(p.amenities_other) || T(p.notes) || (p.amenities || []).length || (p.links || []).length || (p.units || []).some((u) => T(u.type) || T(u.price) || T(u.size) || T(u.note)));
  const S = (v, n) => String(v ?? '').slice(0, n);
  function cleanProject(p) {
    const arr = (x, n, m) => (Array.isArray(x) ? x : []).slice(0, n).map((v) => S(v, m)).filter((v) => v.trim());
    return {
      id: S(p.id, 40), name: S(p.name, 200), location: S(p.location, 300),
      type: S(p.type === 'Ambos' ? 'Villas, Apartamentos' : p.type, 200),
      units: (Array.isArray(p.units) ? p.units : []).slice(0, 40).map((u) => ({ type: S(u && u.type, 200), price: S(u && u.price, 100), size: S(u && u.size, 100), note: S(u && u.note, 300) })),
      links: arr(p.links, 30, 500).filter((l) => /^https?:\/\//i.test(l)),
      delivery: S(p.delivery, 100), payment: S(p.payment, 3000), amenities: arr(p.amenities, 60, 100), amenities_other: S(p.amenities_other, 400), notes: S(p.notes, 3000),
      // campos solo de cursos: se guardan únicamente si tienen algo (así las fichas inmobiliarias no cambian)
      ...(T(p.duration) ? { duration: S(p.duration, 100) } : {}), ...(T(p.audience) ? { audience: S(p.audience, 600) } : {}), ...(T(p.syllabus) ? { syllabus: S(p.syllabus, 3000) } : {}),
    };
  }
  const isAcad = (c) => !!c && c.biz_type === 'academia';
  const unitName = (c) => (isAcad(c) ? 'Curso' : 'Proyecto');
  async function clientProjects(clientId) {
    const { rows } = await pool.query(`SELECT r.id AS rid, r.answers, s.slug, s.title, s.schema FROM responses r JOIN surveys s ON s.id=r.survey_id
      WHERE r.client_id=$1 ORDER BY r.started_at, r.id`, [clientId]);
    const out = [];
    for (const r of rows) for (const it of (r.schema.items || [])) {
      if (it.kind !== 'question' || it.type !== 'project') continue;
      const arr = r.answers[it.id]; if (!Array.isArray(arr)) continue;
      for (const p of arr) if (p && typeof p === 'object' && p.id) out.push({ uid: p.id, project: p, rid: r.rid, qid: it.id, slug: r.slug, title: r.title });
    }
    return out;
  }
  async function mutateAnswers(rid, fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = (await c.query('SELECT answers FROM responses WHERE id=$1 FOR UPDATE', [rid])).rows[0];
      const a = r.answers || {}; fn(a);
      await c.query('UPDATE responses SET answers=$1, updated_at=now() WHERE id=$2', [a, rid]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  async function markKbDirty(clientId) {
    await pool.query('UPDATE clients SET kb_dirty_at=now() WHERE id=$1 AND ghl_token_enc IS NOT NULL AND ghl_kb_id IS NOT NULL', [clientId]);
  }
  function afterAnswers(survey, clientId, answers) {
    const ids = ((survey.schema && survey.schema.items) || []).filter((i) => i.kind === 'question' && i.type === 'project').map((i) => i.id);
    if (ids.some((id) => id in answers)) markKbDirty(clientId).catch(() => {});
  }

  /* ---------- editor de proyectos del perfil (encuesta virtual "__proyectos") ---------- */
  async function virtualAuth(req, res, next) {
    const t = readToken(cookies(req).enc_perfil);
    const c = t && t.c ? (await pool.query('SELECT * FROM clients WHERE id=$1', [t.c])).rows[0] : null;
    if (!c) return res.status(401).json({ error: 'Sesión expirada', relogin: true });
    const loaded = req.get('x-client-key');
    if (loaded && loaded !== String(c.id)) return res.status(409).json({ code: 'session_changed', error: 'Esta pestaña tiene abierto otro cliente distinto al de tu sesión actual. No se guardó nada. Recarga la página.' });
    req.client = c; req.virtual = true;
    req.survey = { id: 0, slug: VIRTUAL, title: 'Proyectos', schema: virtualSchema, thanks_message: '' };
    const pr = await profileResponse(c.id);
    req.resp = { ...pr, email: c.email, name: c.name };
    next();
  }
  const revOf = (p) => crypto.createHash('sha1').update(JSON.stringify(cleanProject(p))).digest('hex').slice(0, 16);
  async function virtualRevs(clientId) { return Object.fromEntries((await clientProjects(clientId)).map((x) => [x.uid, revOf(x.project)])); }
  async function virtualPayload(client) {
    const [projs, files] = await Promise.all([
      clientProjects(client.id),
      pool.query('SELECT f.id, f.question_id, f.filename, f.size, f.orig_size, f.description FROM files f JOIN responses r ON r.id=f.response_id WHERE r.client_id=$1 ORDER BY f.id', [client.id]),
    ]);
    const toVirtual = new Map(projs.map((x) => [`${x.qid}#${x.uid}`, `proyectos#${x.uid}`]));
    const vfiles = files.rows.filter((f) => toVirtual.has(f.question_id)).map((f) => ({ ...f, question_id: toVirtual.get(f.question_id) }));
    const withFiles = new Set(vfiles.map((f) => f.question_id.split('#')[1]));
    const list = projs.filter((x) => !isBlank(x.project) || withFiles.has(x.uid)).map((x) => x.project);
    return { survey: { title: isAcad(client) ? 'Cursos' : 'Proyectos', slug: VIRTUAL, schema: virtualSchema, thanks: '' }, bizType: client.biz_type || 'inmobiliaria', answers: { proyectos: list }, step: 0, status: 'in_progress', files: vfiles, clientKey: String(client.id), revs: Object.fromEntries(projs.map((x) => [x.uid, revOf(x.project)])) };
  }
  async function virtualSave(clientId, arr, removed, base) {
    if (!Array.isArray(arr)) return;
    const removeIds = new Set((Array.isArray(removed) ? removed : []).filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x)));
    const cur = await clientProjects(clientId);
    const curMap = new Map(cur.map((x) => [x.uid, x]));
    const incoming = arr.filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(p.id)).slice(0, 200).map(cleanProject);
    const incIds = new Set(incoming.map((p) => p.id));
    const ops = new Map(); const push = (rid, qid, op) => { const k = rid + '|' + qid; if (!ops.has(k)) ops.set(k, { rid, qid, list: [] }); ops.get(k).list.push(op); };
    let prof = null; const removedKeys = [];
    // control de versiones: si el proyecto cambió en el servidor desde que esta pestaña lo cargó, NO se pisa
    if (base && typeof base === 'object') {
      const stale = incoming.filter((p) => { const e = curMap.get(p.id); return e && base[p.id] !== undefined && base[p.id] !== revOf(e.project) && !util.isDeepStrictEqual(cleanProject(e.project), p); }).map((p) => p.id);
      if (stale.length) { const err = new Error('stale'); err.code = 'stale'; err.ids = stale; throw err; }
    }
    for (const p of incoming) {
      const e = curMap.get(p.id);
      if (e) { if (!util.isDeepStrictEqual(cleanProject(e.project), p)) push(e.rid, e.qid, { t: 'replace', p }); }
      else if (!isBlank(p)) { prof = prof || (await profileResponse(clientId)); push(prof.id, PROFILE_QID, { t: 'add', p }); }
    }
    for (const e of cur) if (!incIds.has(e.uid) && removeIds.has(e.uid)) { push(e.rid, e.qid, { t: 'remove', uid: e.uid }); removedKeys.push([e.rid, `${e.qid}#${e.uid}`]); }
    for (const { rid, qid, list } of ops.values()) {
      await mutateAnswers(rid, (a) => {
        let cur2 = Array.isArray(a[qid]) ? a[qid] : [];
        for (const op of list) {
          if (op.t === 'replace') { const i = cur2.findIndex((x) => x && x.id === op.p.id); if (i >= 0) cur2[i] = op.p; }
          else if (op.t === 'add') { if (!cur2.some((x) => x && x.id === op.p.id)) cur2.push(op.p); }
          else if (op.t === 'remove') cur2 = cur2.filter((x) => !(x && x.id === op.uid));
        }
        a[qid] = cur2;
      });
    }
    for (const [rid, key] of removedKeys) {
      const { rows } = await pool.query('DELETE FROM files WHERE response_id=$1 AND question_id=$2 RETURNING s3_key', [rid, key]);
      await s3Delete(rows.map((r) => r.s3_key));
    }
    if (ops.size) markKbDirty(clientId).catch(() => {});
    return virtualRevs(clientId);
  }
  // a qué respuesta/clave real pertenece un archivo subido desde el editor del perfil
  async function resolveVirtualFile(req, qidParam) {
    const m = /^proyectos#([A-Za-z0-9_-]{1,40})$/.exec(qidParam || ''); if (!m) return null;
    const uid = m[1];
    const e = (await clientProjects(req.client.id)).find((x) => x.uid === uid);
    if (e) return { rid: e.rid, qid: `${e.qid}#${uid}` };
    const pr = await profileResponse(req.client.id);
    await mutateAnswers(pr.id, (a) => { const arr = Array.isArray(a[PROFILE_QID]) ? a[PROFILE_QID] : []; if (!arr.some((x) => x && x.id === uid)) arr.push(cleanProject({ id: uid, units: [{}] })); a[PROFILE_QID] = arr; });
    return { rid: pr.id, qid: `${PROFILE_QID}#${uid}` };
  }

  /* ---------- texto de los proyectos (para el web crawler de GHL y el panel) ---------- */
  const nl = (s) => esc(s).replace(/\n/g, '<br>');
  // Un "documento" = todos los archivos de un proyecto con la misma descripción (categoría – detalle). Código: DOC-<id del primero>.
  function groupDocs(rows) {
    const m = new Map();
    for (const f of rows) {
      const k = `${f.question_id}\n${T(f.description).toLowerCase()}`;
      if (!m.has(k)) m.set(k, { id: f.id, code: `DOC-${f.id}`, question_id: f.question_id, description: T(f.description), files: [] });
      m.get(k).files.push(f);
    }
    return [...m.values()];
  }
  const docTxt = (g) => `${T(g.description)}${g.files.length > 1 ? `, ${g.files.length} archivos` : ''}`;
  async function kbHtml(client) {
    const co = T(client.company) || client.name;
    const projs = (await clientProjects(client.id)).filter((x) => !isBlank(x.project));
    const docsByKey = new Map();
    if (client.kb_docs) {
      const fr = await pool.query(`SELECT f.id, f.question_id, f.description FROM files f JOIN responses r ON r.id=f.response_id
        WHERE r.client_id=$1 AND length(trim(coalesce(f.description,'')))>0 ORDER BY f.id`, [client.id]);
      for (const g of groupDocs(fr.rows)) { if (!docsByKey.has(g.question_id)) docsByKey.set(g.question_id, []); docsByKey.get(g.question_id).push(g); }
    }
    if (isAcad(client)) return kbHtmlCursos(co, projs, docsByKey);
    // Cada dato lleva el nombre del proyecto: GHL parte el texto en trozos y cada trozo debe saber a que proyecto pertenece.
    const body = projs.map((x, i) => {
      const docs = docsByKey.get(`${x.qid}#${x.uid}`) || [];
      const p = x.project;
      const n = esc(T(p.name) || '(sin nombre)');
      const units = (p.units || []).filter((u) => T(u.type) || T(u.price) || T(u.size) || T(u.note));
      const am = [...(p.amenities || []), p.amenities_other].map(T).filter(Boolean);
      const line = (label, val) => `<p>${n} — ${label}: ${val}</p>\n`;
      return `<section>\n<h2>Proyecto ${i + 1}: ${n}</h2>\n`
        + (T(p.location) ? line('Ubicación', esc(T(p.location))) : '')
        + (T(p.type) ? line('Tipo de proyecto', esc(typeTxt(p.type))) : '')
        + (T(p.delivery) ? line('Fecha de entrega', esc(T(p.delivery))) : '')
        + units.map((u) => line('Unidades y precios', `${esc(T(u.type) || 'Unidad')}${T(u.price) ? '. Precio: ' + esc(T(u.price)) : ''}${T(u.size) ? '. Metraje: ' + esc(T(u.size)) : ''}${T(u.note) ? '. Nota: ' + esc(T(u.note)) : ''}`)).join('')
        + (T(p.payment) ? line('Plan de pago', esc(T(p.payment).split(/\r?\n+/).map((x) => x.trim()).filter(Boolean).join('; '))) : '')
        + (am.length ? line('Amenidades', esc(am.join(', '))) : '')
        + (T(p.notes) ? line('Notas', esc(T(p.notes).split(/\r?\n+/).map((x) => x.trim()).filter(Boolean).join(' '))) : '')
        + (docs.length ? line(docs.length > 1 ? 'Documentos que se pueden enviar al cliente' : 'Documento que se puede enviar al cliente', docs.map((d) => `${d.code} (${esc(docTxt(d))})`).join('; ')) : '')
        + '</section>';
    }).join('\n');
    return `<!doctype html>\n<html lang="es">\n<head>\n<meta charset="utf-8">\n<title>Proyectos de ${esc(co)}</title>\n</head>\n<body>\n<h1>Proyectos de ${esc(co)}</h1>\n`
      + (projs.length ? `<p>Información de los proyectos inmobiliarios de ${esc(co)}. Total de proyectos: ${projs.length}.</p>\n${body}\n` : `<p>${esc(co)} aún no ha registrado proyectos.</p>\n`)
      + '</body>\n</html>\n';
  }
  function kbHtmlCursos(co, projs, docsByKey) {
    // igual que los proyectos: cada dato lleva el nombre del curso, porque GHL parte el texto en trozos
    const body = projs.map((x, i) => {
      const docs = docsByKey.get(`${x.qid}#${x.uid}`) || [];
      const n = esc(T(x.project.name) || '(sin nombre)');
      return `<section>\n<h2>Curso ${i + 1}: ${n}</h2>\n`
        + CURSO.lines(x.project).map(([l, v]) => `<p>${n} — ${esc(l)}: ${esc(v)}</p>\n`).join('')
        + (docs.length ? `<p>${n} — ${docs.length > 1 ? 'Documentos que se pueden enviar al interesado' : 'Documento que se puede enviar al interesado'}: ${docs.map((d) => `${d.code} (${esc(docTxt(d))})`).join('; ')}</p>\n` : '')
        + '</section>';
    }).join('\n');
    return `<!doctype html>\n<html lang="es">\n<head>\n<meta charset="utf-8">\n<title>Cursos de ${esc(co)}</title>\n</head>\n<body>\n<h1>Cursos de ${esc(co)}</h1>\n`
      + (projs.length ? `<p>Información de los cursos y programas de ${esc(co)}. Total de cursos: ${projs.length}.</p>\n${body}\n` : `<p>${esc(co)} aún no ha registrado cursos.</p>\n`)
      + '</body>\n</html>\n';
  }
  function cursoText(p, n) {
    return [`Curso ${n}: ${T(p.name) || '(sin nombre)'}`, ...CURSO.lines(p).map(([l, v]) => `${l}: ${v}`), ...((p.links || []).length ? [`Enlaces: ${p.links.join(', ')}`] : [])].join('\n');
  }
  function projectText(p, n) {
    const units = (p.units || []).filter((u) => T(u.type) || T(u.price) || T(u.size) || T(u.note)).map((u) => `   • ${T(u.type) || '?'} — ${T(u.price) || '?'} — ${T(u.size) || '?'}${T(u.note) ? ' — Nota: ' + T(u.note) : ''}`);
    const am = [...(p.amenities || []), p.amenities_other].map(T).filter(Boolean).join(', ');
    return [`Proyecto ${n}: ${T(p.name) || '(sin nombre)'}`, `Ubicación: ${T(p.location)}`, `Tipo: ${typeTxt(p.type)}`, `Entrega: ${T(p.delivery)}`, 'Unidades:', ...units, `Plan de pago: ${T(p.payment)}`, `Amenidades: ${am}`, ...(T(p.notes) ? [`Notas: ${T(p.notes)}`] : []), ...((p.links || []).length ? [`Enlaces: ${p.links.join(', ')}`] : [])].join('\n');
  }
  app.get('/kb/:token', async (req, res) => {
    const t = req.params.token;
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return res.status(404).type('text/plain').send('No disponible');
    const c = (await pool.query('SELECT id, name, company, kb_docs, biz_type FROM clients WHERE kb_token=$1', [t])).rows[0];
    if (!c) return res.status(404).type('text/plain').send('No disponible');
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(await kbHtml(c));
  });
  async function ensureKbToken(clientId) {
    const { rows } = await pool.query('UPDATE clients SET kb_token=COALESCE(kb_token,$1) WHERE id=$2 RETURNING kb_token', [crypto.randomBytes(24).toString('base64url'), clientId]);
    return rows[0] && rows[0].kb_token;
  }

  /* ---------- API de GHL ---------- */
  async function ghlReq(c, method, p, { query, body } = {}) {
    const url = new URL(GHL_BASE + p);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const r = await fetch(url, {
      method, signal: AbortSignal.timeout(25000),
      headers: { Authorization: `Bearer ${c.tok}`, Version: '2021-07-28', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text(); let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text.slice(0, 200) }; }
    if (!r.ok) throw new Error(`GHL ${method} ${p} → ${r.status}: ${JSON.stringify(j).slice(0, 220)}`);
    return j;
  }
  // GHL puede devolver la lista directo en `data`, o dentro de un objeto (data.knowledgeBases, data.data...)
  function kbArray(j) {
    const d = j && j.data;
    for (const c of [d, d && d.knowledgeBases, d && d.data, d && d.items, j && j.knowledgeBases, j && j.items]) if (Array.isArray(c)) return c;
    if (d && typeof d === 'object') for (const v of Object.values(d)) if (Array.isArray(v)) return v;
    return null;
  }
  async function listKbs(c) {
    const j = await ghlReq(c, 'GET', '/knowledge-bases/', { query: { locationId: c.loc, limit: 50 } });
    const arr = kbArray(j);
    if (!arr) throw new Error('GHL respondió, pero en un formato inesperado al listar las bases de conocimiento (campos: ' + Object.keys(j || {}).join(', ') + (j && j.data && typeof j.data === 'object' ? ' / data: ' + Object.keys(j.data).join(', ') : '') + ')');
    return arr.map((k) => ({ id: k.id || k._id || k.knowledgeBaseId, name: k.name || k.title || '(sin nombre)' })).filter((k) => k.id);
  }
  const connOf = (row) => (row.ghl_token_enc && row.ghl_location_id && row.ghl_kb_id ? { tok: dec(row.ghl_token_enc), loc: row.ghl_location_id, kb: row.ghl_kb_id } : null);

  async function syncProjects(row, c) {
    const token = row.kb_token || (await ensureKbToken(row.id));
    if (!publicBase()) throw new Error('Falta la dirección pública de Encuesty (APP_URL)');
    const url = `${publicBase()}/kb/${token}`;
    let ids = [];
    try {
      const j = await ghlReq(c, 'GET', '/knowledge-bases/crawler', { query: { knowledgeBaseId: c.kb, locationId: c.loc, query: token, page: 1, pageLength: 50 } });
      const urls = Array.isArray(j.urls) ? j.urls : Array.isArray(j.data && j.data.urls) ? j.data.urls : Array.isArray(j.data) ? j.data : [];
      ids = urls.filter((u) => String(u.url || '').includes(token)).map((u) => u.id || u._id).filter(Boolean);
    } catch { /* si no se puede listar, se intenta igual el escaneo */ }
    if (ids.length) await ghlReq(c, 'DELETE', '/knowledge-bases/crawler', { body: { knowledgeBaseId: c.kb, locationId: c.loc, urlIds: ids, deleteAll: false } });
    await ghlReq(c, 'POST', '/knowledge-bases/crawler', { body: { url, option: 'Exact', knowledgeBaseId: c.kb, locationId: c.loc, autoTrain: true } });
  }
  async function syncFaqs(row, c) {
    const { rows } = await pool.query("SELECT * FROM client_faqs WHERE client_id=$1 AND sync_state IN ('pending','delete','error') ORDER BY id", [row.id]);
    const errs = [];
    for (const f of rows) {
      try {
        if (f.sync_state === 'delete') {
          if (f.ghl_faq_id) await ghlReq(c, 'DELETE', `/knowledge-bases/faqs/${encodeURIComponent(f.ghl_faq_id)}`);
          await pool.query('DELETE FROM client_faqs WHERE id=$1', [f.id]);
        } else if (f.ghl_faq_id) {
          await ghlReq(c, 'PUT', `/knowledge-bases/faqs/${encodeURIComponent(f.ghl_faq_id)}`, { body: { question: f.question, answer: f.answer } });
          await pool.query("UPDATE client_faqs SET sync_state='synced', sync_error=NULL WHERE id=$1", [f.id]);
        } else {
          const j = await ghlReq(c, 'POST', '/knowledge-bases/faqs', { body: { question: f.question, answer: f.answer, knowledgeBaseId: c.kb, locationId: c.loc } });
          const id = (j.faq && (j.faq.id || j.faq._id)) || (j.data && (j.data.id || j.data._id || (j.data.faq && (j.data.faq.id || j.data.faq._id)))) || j.id;
          if (!id) throw new Error('GHL no devolvió el id de la pregunta');
          await pool.query("UPDATE client_faqs SET ghl_faq_id=$1, sync_state='synced', sync_error=NULL WHERE id=$2", [String(id), f.id]);
        }
      } catch (e) { errs.push(e.message); await pool.query("UPDATE client_faqs SET sync_state=CASE WHEN sync_state='delete' THEN 'delete' ELSE 'error' END, sync_error=$1 WHERE id=$2", [e.message.slice(0, 300), f.id]); }
    }
    if (errs.length) throw new Error(`Preguntas y respuestas: ${errs[0]}${errs.length > 1 ? ` (+${errs.length - 1} más)` : ''}`);
  }
  const syncing = new Set();
  async function syncClient(clientId, opts = {}) {
    if (syncing.has(clientId)) return { skipped: 'ya en curso' };
    syncing.add(clientId);
    try {
      const row = (await pool.query('SELECT * FROM clients WHERE id=$1', [clientId])).rows[0];
      const c = row && connOf(row); if (!c) return { skipped: 'sin conexión con GHL' };
      const started = new Date(); const errors = [];
      const projects = opts.projects !== false && (opts.force || row.kb_dirty_at);
      if (projects) {
        try { await syncProjects(row, c); await pool.query('UPDATE clients SET kb_dirty_at=NULL WHERE id=$1 AND kb_dirty_at <= $2', [clientId, started]); }
        catch (e) { errors.push('Proyectos: ' + e.message); }
      }
      if (opts.faqs !== false) { try { await syncFaqs(row, c); } catch (e) { errors.push(e.message); } }
      await pool.query('UPDATE clients SET kb_synced_at=CASE WHEN $2::text IS NULL THEN now() ELSE kb_synced_at END, kb_error=$2 WHERE id=$1', [clientId, errors.join(' | ').slice(0, 600) || null]);
      return { ok: !errors.length, errors, projects: !!projects };
    } catch (e) { console.error('[sync]', e.message); return { ok: false, errors: [e.message] }; }
    finally { syncing.delete(clientId); }
  }
  let busy = false;
  async function workerTick() {
    if (busy) return; busy = true;
    try {
      const { rows } = await pool.query(`SELECT id FROM clients WHERE ghl_token_enc IS NOT NULL AND ghl_kb_id IS NOT NULL AND (
        (kb_dirty_at IS NOT NULL AND kb_dirty_at < now() - make_interval(secs => $1))
        OR EXISTS (SELECT 1 FROM client_faqs f WHERE f.client_id=clients.id AND f.sync_state IN ('pending','delete')))`, [DEBOUNCE_MS / 1000]);
      for (const r of rows) {
        const dirty = (await pool.query('SELECT (kb_dirty_at IS NOT NULL AND kb_dirty_at < now() - make_interval(secs => $2)) AS d FROM clients WHERE id=$1', [r.id, DEBOUNCE_MS / 1000])).rows[0].d;
        await syncClient(r.id, { projects: dirty, force: dirty });
      }
    } catch (e) { console.error('[worker]', e.message); } finally { busy = false; }
  }

  /* ---------- perfil del cliente ---------- */
  // Un correo puede ser el principal de una empresa o uno de sus colaboradores (varias personas, la misma empresa)
  async function findClientByEmail(email) {
    const e = String(email || '').trim().toLowerCase();
    const c = (await pool.query('SELECT * FROM clients WHERE lower(email)=$1', [e])).rows[0];
    if (c) return { client: c, member: null };
    const m = (await pool.query('SELECT * FROM client_members WHERE lower(email)=$1', [e])).rows[0];
    if (!m) return null;
    const cc = (await pool.query('SELECT * FROM clients WHERE id=$1', [m.client_id])).rows[0];
    return cc ? { client: cc, member: m } : null;
  }
  async function perfilAuth(req, res, next) {
    const t = readToken(cookies(req).enc_perfil);
    const c = t && t.c ? (await pool.query('SELECT * FROM clients WHERE id=$1', [t.c])).rows[0] : null;
    if (!c) return res.status(401).json({ error: 'Sesión expirada', relogin: true });
    req.client = c; req.memberId = t && t.m ? t.m : null; next();
  }
  app.get(['/perfil', '/mi-empresa'], (req, res) => res.sendFile(path.join(PUB, 'perfil.html')));
  app.post('/api/perfil/start', async (req, res) => {
    try {
      if (rateLimit('pstart:' + req.ip, 30, 10 * 60 * 1000)) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
      const email = String(req.body.email || '').trim().toLowerCase(), name = String(req.body.name || '').trim(), company = String(req.body.company || '').trim();
      if (!validEmail(email)) return res.status(400).json({ error: 'Escribe un correo válido.' });
      const found = await findClientByEmail(email); let c = found && found.client; const member = found && found.member;
      if (!c) {
        if (!name || !company) return res.json({ needName: true });
        c = (await pool.query('INSERT INTO clients (email,name,company) VALUES ($1,$2,$3) RETURNING *', [email, name.slice(0, 120), company.slice(0, 120)])).rows[0];
      }
      setCookie(res, 'enc_perfil', makeToken({ c: c.id, ...(member ? { m: member.id } : {}) }), 90);
      res.json({ ok: true, name: member && member.name ? member.name : c.name });
    } catch (e) { console.error(e); res.status(500).json({ error: 'Error del servidor.' }); }
  });
  // El admin entra a "Mi empresa" como ese cliente (en otra pestaña) para ver y editar lo mismo que el cliente.
  app.get('/api/admin/clients/:id/ver-empresa', adminAuth, async (req, res) => {
    const r = await pool.query('SELECT id FROM clients WHERE id=$1', [req.params.id]);
    if (!r.rowCount) return res.status(404).type('text/plain').send('No existe');
    setCookie(res, 'enc_perfil', makeToken({ c: r.rows[0].id, adm: 1 }), 1);
    res.redirect('/perfil');
  });
  app.post('/api/perfil/logout', (req, res) => { setCookie(res, 'enc_perfil', '', 0); res.json({ ok: true }); });
  const faqRow = (f) => ({ id: f.id, question: f.question, answer: f.answer, state: f.sync_state });
  app.get('/api/perfil/me', perfilAuth, async (req, res) => {
    const c = req.client;
    const surveys = (await pool.query(`SELECT s.slug, s.title, r.status, r.completed_at FROM responses r JOIN surveys s ON s.id=r.survey_id
      WHERE r.client_id=$1 AND left(s.slug,2)<>'__' AND s.published ORDER BY r.started_at`, [c.id])).rows;
    const faqs = (await pool.query("SELECT * FROM client_faqs WHERE client_id=$1 AND sync_state<>'delete' ORDER BY id", [c.id])).rows.map(faqRow);
    const mem = req.memberId ? (await pool.query('SELECT name, email FROM client_members WHERE id=$1 AND client_id=$2', [req.memberId, c.id])).rows[0] : null;
    res.json({ admin: !!(readToken(cookies(req).enc_perfil) || {}).adm, name: (mem && mem.name) || c.name, company: c.company || '', email: mem ? mem.email : c.email, bizType: c.biz_type || 'inmobiliaria', surveys, faqs, faqMax: FAQ_MAX,
      connected: !!(c.ghl_token_enc && c.ghl_kb_id), syncedAt: c.kb_synced_at, syncError: !!c.kb_error, pendingSync: !!c.kb_dirty_at });
  });
  function faqInput(body) {
    const q = String(body.question || '').trim(), a = String(body.answer || '').trim();
    if (!q || !a) return { error: 'Escribe la pregunta y la respuesta.' };
    if (q.length > FAQ_MAX || a.length > FAQ_MAX) return { error: `La pregunta y la respuesta pueden tener máximo ${FAQ_MAX} caracteres.` };
    return { q, a };
  }
  const kick = (clientId) => setImmediate(() => syncClient(clientId, { projects: false }).catch(() => {}));
  const connected = (c) => !!(c.ghl_token_enc && c.ghl_kb_id);
  app.post('/api/perfil/faqs', perfilAuth, async (req, res) => {
    const v = faqInput(req.body); if (v.error) return res.status(400).json({ error: v.error });
    const n = (await pool.query("SELECT count(*)::int AS n FROM client_faqs WHERE client_id=$1 AND sync_state<>'delete'", [req.client.id])).rows[0].n;
    if (n >= 500) return res.status(400).json({ error: 'Llegaste al máximo de preguntas y respuestas.' });
    const f = (await pool.query('INSERT INTO client_faqs (client_id, question, answer, sync_state) VALUES ($1,$2,$3,$4) RETURNING *', [req.client.id, v.q, v.a, connected(req.client) ? 'pending' : 'local'])).rows[0];
    if (connected(req.client)) kick(req.client.id);
    res.json({ ok: true, faq: faqRow(f) });
  });
  app.put('/api/perfil/faqs/:id', perfilAuth, async (req, res) => {
    const v = faqInput(req.body); if (v.error) return res.status(400).json({ error: v.error });
    const f = (await pool.query(`UPDATE client_faqs SET question=$1, answer=$2, updated_at=now(), sync_state=$3 WHERE id=$4 AND client_id=$5 AND sync_state<>'delete' RETURNING *`,
      [v.q, v.a, connected(req.client) ? 'pending' : 'local', req.params.id, req.client.id])).rows[0];
    if (!f) return res.status(404).json({ error: 'No existe.' });
    if (connected(req.client)) kick(req.client.id);
    res.json({ ok: true, faq: faqRow(f) });
  });
  app.delete('/api/perfil/faqs/:id', perfilAuth, async (req, res) => {
    const f = (await pool.query('SELECT * FROM client_faqs WHERE id=$1 AND client_id=$2', [req.params.id, req.client.id])).rows[0];
    if (!f) return res.status(404).json({ error: 'No existe.' });
    if (connected(req.client) && f.ghl_faq_id) { await pool.query("UPDATE client_faqs SET sync_state='delete' WHERE id=$1", [f.id]); kick(req.client.id); }
    else await pool.query('DELETE FROM client_faqs WHERE id=$1', [f.id]);
    res.json({ ok: true });
  });

  /* ---------- panel de administración: clientes y conexión con GHL ---------- */
  app.get('/api/admin/clients', adminAuth, async (req, res) => {
    setBase(baseUrl(req));
    const { rows } = await pool.query(`SELECT c.id, c.name, c.company, c.email, c.created_at, c.biz_type, (c.ghl_token_enc IS NOT NULL AND c.ghl_kb_id IS NOT NULL) AS connected,
      c.kb_synced_at, c.kb_error, c.kb_dirty_at,
      (SELECT count(*)::int FROM responses r JOIN surveys s ON s.id=r.survey_id WHERE r.client_id=c.id AND left(s.slug,2)<>'__') AS surveys,
      (SELECT count(*)::int FROM client_faqs f WHERE f.client_id=c.id AND f.sync_state<>'delete') AS faqs
      FROM clients c ORDER BY c.created_at DESC`);
    for (const r of rows) r.projects = (await clientProjects(r.id)).filter((x) => !isBlank(x.project)).length;
    res.json({ clients: rows, baseUrl: baseUrl(req) });
  });
  async function clientDetail(req, id) {
    const c = (await pool.query('SELECT * FROM clients WHERE id=$1', [id])).rows[0]; if (!c) return null;
    setBase(baseUrl(req));
    const token = await ensureKbToken(id);
    const allProjs = await clientProjects(id);
    const projs = allProjs.filter((x) => !isBlank(x.project));
    const keyToProj = new Map(allProjs.map((x, i) => [`${x.qid}#${x.uid}`, T(x.project.name) || `${unitName(c)} ${i + 1}`]));
    const docRows = (await pool.query(`SELECT f.id, f.question_id, f.filename, f.size, f.orig_size, f.description FROM files f JOIN responses r ON r.id=f.response_id
      WHERE r.client_id=$1 AND f.question_id LIKE '%#%' ORDER BY f.id`, [id])).rows.filter((f) => keyToProj.has(f.question_id));
    const groupOf = new Map(); for (const g of groupDocs(docRows.filter((f) => T(f.description)))) for (const f of g.files) groupOf.set(f.id, g.code);
    const faqs = (await pool.query("SELECT * FROM client_faqs WHERE client_id=$1 AND sync_state<>'delete' ORDER BY id", [id])).rows;
    return {
      client: { id: c.id, name: c.name, company: c.company || '', email: c.email, bizType: c.biz_type || 'inmobiliaria' },
      members: (await pool.query('SELECT id, email, name, created_at FROM client_members WHERE client_id=$1 ORDER BY id', [id])).rows,
      ghl: { hasToken: !!c.ghl_token_enc, locationId: c.ghl_location_id || '', kbId: c.ghl_kb_id || '', connected: !!(c.ghl_token_enc && c.ghl_kb_id), syncedAt: c.kb_synced_at, error: c.kb_error, dirty: !!c.kb_dirty_at, kbDocs: !!c.kb_docs },
      docs: docRows.map((f) => ({ id: f.id, code: groupOf.get(f.id) || `DOC-${f.id}`, filename: f.filename, size: Number(f.size), origSize: f.orig_size ? Number(f.orig_size) : null, description: f.description || '', project: keyToProj.get(f.question_id) })),
      kbUrl: `${publicBase()}/kb/${token}`,
      projects: projs.map((x, i) => ({ origin: x.slug === PROFILE_SLUG ? 'Perfil' : x.title, text: isAcad(c) ? cursoText(x.project, i + 1) : projectText(x.project, i + 1) })),
      faqs: faqs.map((f) => ({ id: f.id, question: f.question, answer: f.answer, state: f.sync_state, error: f.sync_error })),
      agent: await agentInfo(req, id),
    };
  }
  app.get('/api/admin/clients/:id', adminAuth, async (req, res) => {
    const d = await clientDetail(req, req.params.id); if (!d) return res.status(404).json({ error: 'No existe' });
    res.json(d);
  });
  // tipo de negocio del cliente: cambia las etiquetas (Proyectos ↔ Cursos), la ficha y la página para el Web crawler
  app.put('/api/admin/clients/:id/tipo', adminAuth, async (req, res) => {
    const t = String(req.body.bizType || '');
    if (!['inmobiliaria', 'academia'].includes(t)) return res.status(400).json({ error: 'Tipo no válido.' });
    const r = await pool.query('UPDATE clients SET biz_type=$1 WHERE id=$2 RETURNING id', [t, req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'No existe' });
    markKbDirty(Number(req.params.id)).catch(() => {});
    res.json({ ok: true });
  });
  // guardar credenciales de la subcuenta, probar y elegir la base de conocimientos
  app.put('/api/admin/clients/:id/ghl', adminAuth, async (req, res) => {
    const id = req.params.id;
    const c = (await pool.query('SELECT * FROM clients WHERE id=$1', [id])).rows[0]; if (!c) return res.status(404).json({ error: 'No existe' });
    const locationId = String(req.body.locationId || c.ghl_location_id || '').trim();
    const newToken = String(req.body.token || '').trim();
    if (!locationId) return res.status(400).json({ error: 'Falta el Location ID de la subcuenta.' });
    if (!newToken && !c.ghl_token_enc) return res.status(400).json({ error: 'Falta el token de API.' });
    const tokEnc = newToken ? enc(newToken) : c.ghl_token_enc;
    const tok = newToken || dec(c.ghl_token_enc);
    let kbs;
    try { kbs = await listKbs({ tok, loc: locationId }); }
    catch (e) {
      await pool.query('UPDATE clients SET ghl_token_enc=$1, ghl_location_id=$2, ghl_kb_id=NULL, kb_error=$3 WHERE id=$4', [tokEnc, locationId, e.message.slice(0, 300), id]);
      return res.json({ ok: false, error: e.message });
    }
    if (!kbs.length) {
      await pool.query('UPDATE clients SET ghl_token_enc=$1, ghl_location_id=$2, ghl_kb_id=NULL, kb_error=$3 WHERE id=$4', [tokEnc, locationId, 'La subcuenta no tiene bases de conocimiento', id]);
      return res.json({ ok: false, error: 'La conexión funciona, pero esa subcuenta no tiene ninguna base de conocimientos.', knowledgeBases: [] });
    }
    const want = String(req.body.kbId || '').trim();
    const pick = kbs.find((k) => k.id === want) || kbs.find((k) => k.id === c.ghl_kb_id) || kbs.find((k) => /existing|default|predeterminad/i.test(k.name)) || kbs[0];
    const changed = pick.id !== c.ghl_kb_id;
    await pool.query(`UPDATE clients SET ghl_token_enc=$1, ghl_location_id=$2, ghl_kb_id=$3, kb_error=NULL, kb_dirty_at=now() - interval '1 hour', kb_token=COALESCE(kb_token,$4) WHERE id=$5`,
      [tokEnc, locationId, pick.id, crypto.randomBytes(24).toString('base64url'), id]);
    if (changed) {
      await pool.query("DELETE FROM client_faqs WHERE client_id=$1 AND sync_state='delete'", [id]);
      await pool.query("UPDATE client_faqs SET sync_state='pending', ghl_faq_id=NULL WHERE client_id=$1", [id]);
    } else await pool.query("UPDATE client_faqs SET sync_state='pending' WHERE client_id=$1 AND sync_state='local'", [id]);
    setBase(baseUrl(req));
    setImmediate(() => syncClient(Number(id), { force: true }).catch(() => {}));
    res.json({ ok: true, knowledgeBases: kbs, kbId: pick.id, kbName: pick.name });
  });
  app.delete('/api/admin/clients/:id/ghl', adminAuth, async (req, res) => {
    await pool.query('UPDATE clients SET ghl_token_enc=NULL, ghl_location_id=NULL, ghl_kb_id=NULL, kb_dirty_at=NULL, kb_error=NULL, kb_synced_at=NULL WHERE id=$1', [req.params.id]);
    await pool.query("DELETE FROM client_faqs WHERE client_id=$1 AND sync_state='delete'", [req.params.id]);
    await pool.query("UPDATE client_faqs SET sync_state='local', ghl_faq_id=NULL, sync_error=NULL WHERE client_id=$1", [req.params.id]);
    res.json({ ok: true });
  });
  // Personas con acceso a la misma empresa (varios correos, un solo perfil)
  app.post('/api/admin/clients/:id/members', adminAuth, async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase(), name = String(req.body.name || '').trim().slice(0, 120);
    if (!validEmail(email)) return res.status(400).json({ error: 'Escribe un correo válido.' });
    if (!name) return res.status(400).json({ error: 'Escribe el nombre de la persona.' });
    const cl = (await pool.query('SELECT id FROM clients WHERE id=$1', [req.params.id])).rows[0]; if (!cl) return res.status(404).json({ error: 'No existe' });
    const prim = (await pool.query('SELECT id, name FROM clients WHERE lower(email)=$1', [email])).rows[0];
    if (prim) return res.status(409).json({ error: prim.id === cl.id ? 'Ese correo ya es el principal de esta empresa.' : `Ese correo ya está registrado como otra empresa (${prim.name}).` });
    const dup = (await pool.query('SELECT client_id FROM client_members WHERE lower(email)=$1', [email])).rows[0];
    if (dup) return res.status(409).json({ error: dup.client_id === cl.id ? 'Esa persona ya tiene acceso a esta empresa.' : 'Ese correo ya tiene acceso a otra empresa.' });
    await pool.query('INSERT INTO client_members (client_id, email, name) VALUES ($1,$2,$3)', [cl.id, email, name]);
    res.json({ ok: true, members: (await pool.query('SELECT id, email, name, created_at FROM client_members WHERE client_id=$1 ORDER BY id', [cl.id])).rows });
  });
  app.delete('/api/admin/clients/:id/members/:mid', adminAuth, async (req, res) => {
    await pool.query('DELETE FROM client_members WHERE id=$1 AND client_id=$2', [req.params.mid, req.params.id]);
    res.json({ ok: true });
  });
  app.put('/api/admin/clients/:id', adminAuth, async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'Escribe un nombre.' });
    const company = req.body.company === undefined ? null : String(req.body.company || '').trim().slice(0, 120);
    const r = await pool.query('UPDATE clients SET name=$1, company=CASE WHEN $3::boolean THEN $4 ELSE company END WHERE id=$2 RETURNING id', [name, req.params.id, company !== null, company || null]);
    if (!r.rowCount) return res.status(404).json({ error: 'No existe' });
    markKbDirty(Number(req.params.id)).catch(() => {});
    res.json({ ok: true, name });
  });
  app.delete('/api/admin/clients/:id', adminAuth, async (req, res) => {
    const keys = (await pool.query('SELECT f.s3_key FROM files f JOIN responses r ON r.id=f.response_id WHERE r.client_id=$1 AND f.s3_key IS NOT NULL', [req.params.id])).rows.map((r) => r.s3_key);
    const d = await pool.query('DELETE FROM clients WHERE id=$1', [req.params.id]);
    await s3Delete(keys);
    res.json({ ok: true, deleted: d.rowCount });
  });
  app.put('/api/admin/clients/:id/kbdocs', adminAuth, async (req, res) => {
    await pool.query(`UPDATE clients SET kb_docs=$1, kb_dirty_at=CASE WHEN ghl_token_enc IS NOT NULL AND ghl_kb_id IS NOT NULL THEN now() ELSE kb_dirty_at END WHERE id=$2`, [!!req.body.enabled, req.params.id]);
    res.json({ ok: true });
  });
  app.post('/api/admin/clients/:id/sync', adminAuth, async (req, res) => {
    setBase(baseUrl(req));
    const r = await syncClient(Number(req.params.id), { force: true });
    res.json(r);
  });


  /* ---------- herramienta de envío de documentos para el agente de IA ---------- */
  const SEND_TYPE = { TYPE_WHATSAPP: 'WhatsApp', TYPE_SMS: 'SMS', TYPE_CAMPAIGN_SMS: 'SMS', TYPE_EMAIL: 'Email', TYPE_CAMPAIGN_EMAIL: 'Email', TYPE_INSTAGRAM: 'IG', TYPE_FACEBOOK: 'FB', TYPE_LIVE_CHAT: 'Live_Chat', TYPE_WEBCHAT: 'Live_Chat' };
  const CH_ALIAS = { whatsapp: 'WhatsApp', wa: 'WhatsApp', sms: 'SMS', mms: 'SMS', email: 'Email', correo: 'Email', mail: 'Email', instagram: 'IG', ig: 'IG', facebook: 'FB', messenger: 'FB', fb: 'FB', chat: 'Live_Chat', webchat: 'Live_Chat', live_chat: 'Live_Chat' };
  const CH_NAME = { WhatsApp: 'WhatsApp', SMS: 'SMS', IG: 'Instagram', FB: 'Facebook', Live_Chat: 'chat web', Custom: 'canal externo', Email: 'correo electrónico' };
  const STOP = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'en', 'para', 'por', 'con', 'al', 'me', 'mi', 'quiero', 'favor', 'envia', 'enviame', 'mandame', 'manda', 'envie', 'documento', 'archivo']);
  const NUMW = { uno: '1', una: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6' };
  const toks = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean)
    .map((w) => NUMW[w] || w).filter((w) => !STOP.has(w))
    .map((w) => (w.length > 4 && w.endsWith('ones') ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));
  const score = (q, set) => (q.length ? q.filter((w) => set.has(w)).length / q.length : 0);
  const newKey = () => crypto.randomBytes(24).toString('base64url');
  async function ensureAgentKey(clientId) {
    const { rows } = await pool.query('UPDATE clients SET agent_key=COALESCE(agent_key,$1) WHERE id=$2 RETURNING agent_key', [newKey(), clientId]);
    return rows[0] && rows[0].agent_key;
  }
  // documentos que el agente puede enviar: archivos con descripción, de los proyectos de este cliente
  async function sendableDocs(clientId) {
    const projs = await clientProjects(clientId);
    const cl = (await pool.query('SELECT biz_type FROM clients WHERE id=$1', [clientId])).rows[0];
    const names = new Map(projs.map((x, i) => [`${x.qid}#${x.uid}`, T(x.project.name) || `${unitName(cl)} ${i + 1}`]));
    const { rows } = await pool.query(`SELECT f.id, f.filename, f.mime, f.size, f.description, f.question_id, f.s3_key FROM files f JOIN responses r ON r.id=f.response_id
      WHERE r.client_id=$1 AND f.question_id LIKE '%#%' AND length(trim(coalesce(f.description,'')))>0 ORDER BY f.id`, [clientId]);
    return groupDocs(rows.filter((f) => names.has(f.question_id))).map((g) => ({ ...g, ids: new Set(g.files.map((f) => f.id)), project: names.get(g.question_id), set: new Set([...toks(g.description), ...toks(names.get(g.question_id))]) }));
  }
  const label = (d) => `${d.code} · ${d.files ? docTxt(d) : T(d.description)} (${d.project})`;
  function resolveRequests(rawList, docs, project) {
    const out = { send: [], notFound: [], ambiguous: [] }; const seen = new Set();
    let pool_ = docs;
    if (project) { const pq = toks(project); if (pq.length) { const hit = docs.filter((d) => score(pq, new Set(toks(d.project))) >= 0.6); if (hit.length) pool_ = hit; } }
    const add = (d) => { if (!seen.has(d.id)) { seen.add(d.id); out.send.push(d); } };
    for (const raw of rawList) {
      const codes = [...String(raw).matchAll(/DOC-?\s*(\d+)/gi)].map((m) => Number(m[1]));
      if (codes.length) { for (const id of codes) { const d = docs.find((x) => x.ids.has(id)); if (d) add(d); else out.notFound.push(`DOC-${id}`); } continue; }
      const q = toks(raw); if (!q.length) continue;
      const ranked = pool_.map((d) => ({ d, s: score(q, d.set) })).sort((a, b) => b.s - a.s);
      const best = ranked[0];
      if (!best || best.s < 0.6) { out.notFound.push(String(raw).trim()); continue; }
      const close = ranked.filter((r) => r.s >= 0.6 && r.s >= best.s - 0.2);
      // varias opciones del mismo proyecto: si piden en plural ("fotos", "planos") o todas se llaman igual, se envían todas
      const head = String(raw).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).find((w) => w && !STOP.has(w)) || '';
      const sameDesc = new Set(close.map((r) => toks(r.d.description).join(' '))).size === 1;
      if (close.length > 1 && new Set(close.map((r) => r.d.project)).size === 1 && (sameDesc || (head.length > 3 && head.endsWith('s')))) close.forEach((r) => add(r.d));
      else if (close.length > 1) out.ambiguous.push({ pedido: String(raw).trim(), opciones: close.slice(0, 5).map((r) => label(r.d)) });
      else add(best.d);
    }
    return out;
  }
  const isActivity = (t) => /^TYPE_ACTIVITY|INTERNAL_COMMENT/.test(t || '');
  // De qué forma se le puede escribir al cliente, según el tipo de mensaje que él usó (y su proveedor, si es externo)
  function classify(kind, provider, tags) {
    const wa = (tags || []).some((t) => /whatsapp/i.test(t));
    const ext = wa ? 'WhatsApp (proveedor externo)' : 'canal externo';
    if (kind === 'TYPE_CUSTOM_PROVIDER_SMS' || kind === 'TYPE_CUSTOM_SMS') {
      if (!provider) return { error: 'el canal externo de esa conversación no indica su proveedor' };
      const sms = { type: 'SMS', providerId: provider }, custom = { type: 'Custom', providerId: provider };
      return { variants: kind === 'TYPE_CUSTOM_SMS' ? [sms, custom] : [custom, sms], label: ext };
    }
    if (kind === 'TYPE_CUSTOM_EMAIL' || kind === 'TYPE_CUSTOM_PROVIDER_EMAIL') {
      if (!provider) return { error: 'el canal externo de esa conversación no indica su proveedor' };
      return { variants: [{ type: 'Email', providerId: provider }], label: 'correo (proveedor externo)' };
    }
    const type = SEND_TYPE[kind];
    return type ? { variants: [{ type }], label: CH_NAME[type] || type } : { error: `no pude saber el canal (último mensaje: ${kind || 'desconocido'})` };
  }
  // Nombre del contacto en GHL (para mostrarlo en el panel en vez del id). '' si no se puede saber.
  const nameCache = new Map();
  async function contactNameOf(c, contactId) {
    const ck = c.loc + ':' + contactId; if (nameCache.has(ck)) return nameCache.get(ck);
    let name = '';
    try {
      const j = await ghlReq(c, 'GET', '/conversations/search', { query: { locationId: c.loc, contactId, limit: 1 } });
      const v = (j.conversations || [])[0] || {};
      name = String(v.fullName || v.contactName || [v.firstName, v.lastName].filter(Boolean).join(' ') || '').trim();
    } catch { /* sin permiso o sin conversación */ }
    if (!name) {
      try { const j = await ghlReq(c, 'GET', '/contacts/' + encodeURIComponent(contactId)); const k = j.contact || j; name = String(k.name || [k.firstName, k.lastName].filter(Boolean).join(' ') || '').trim(); } catch { /* el token puede no tener ese permiso */ }
    }
    name = name.slice(0, 120); if (name) nameCache.set(ck, name); return name;
  }
  async function detectChannel(c, contactId, override) {
    const k = String(override || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (CH_ALIAS[k]) return { variants: [{ type: CH_ALIAS[k] }], label: CH_NAME[CH_ALIAS[k]] || CH_ALIAS[k] };
    const j = await ghlReq(c, 'GET', '/conversations/search', { query: { locationId: c.loc, contactId, limit: 1, sortBy: 'last_message_date', sort: 'desc' } });
    const conv = (j.conversations || [])[0];
    if (!conv) return { error: 'no hay una conversación con ese contacto' };
    let kind = conv.lastMessageType, provider = conv.lastMessageConversationProviderId;
    // el último mensaje del CLIENTE dice más que el resumen de la conversación (que puede ser una nota o un registro de la IA)
    try {
      const m = await ghlReq(c, 'GET', `/conversations/${encodeURIComponent(conv.id)}/messages`, { query: { limit: 15 } });
      const list = m.messages && Array.isArray(m.messages.messages) ? m.messages.messages : Array.isArray(m.messages) ? m.messages : [];
      const inb = list.find((x) => x.direction === 'inbound' && x.messageType && !isActivity(x.messageType));
      if (inb) { kind = inb.messageType; provider = inb.conversationProviderId || provider; }
    } catch { /* sin permiso para leer mensajes: se usa lo que dice la conversación */ }
    return classify(kind, provider, conv.tags);
  }
  const safeFileName = (d) => {
    const ext = (String(d.filename).match(/\.[A-Za-z0-9]{1,5}$/) || [''])[0];
    return (T(d.description).replace(/[\\/:*?"<>|\r\n]+/g, ' ').slice(0, 80).trim() || 'documento') + ext;
  };
  const mediaKind = (mime, name) => (/^image\//i.test(mime) || /\.(jpe?g|png|webp|gif)$/i.test(name)) ? 'image' : (/^video\//i.test(mime) || /\.(mp4|mov|3gp)$/i.test(name)) ? 'video' : 'document';
  // Sin texto: el archivo va solo. Si GHL exige un texto (rechaza el mensaje vacío), se reintenta con la descripción.
  function buildBody(v, contactId, d, url, name, caption) {
    const desc = T(d.description);
    const body = v.type === 'Email'
      ? { type: 'Email', contactId, subject: desc, html: `<p>Hola, te comparto el documento que pediste:</p><p><b>${esc(desc)}</b></p><p>Lo encontrarás adjunto en este correo.</p>` }
      : { type: v.type, contactId, ...(caption ? { message: desc } : {}) };
    if (v.type === 'WhatsApp') body.whatsapp = { type: 'media', media: { type: mediaKind(d.mime, d.filename), url, name } };
    else body.attachments = [url];
    if (v.providerId) body.conversationProviderId = v.providerId;
    return body;
  }
  async function sendOne(c, clientId, contactId, ch, d) {
    const ins = (await pool.query('INSERT INTO agent_sends (client_id, contact_id, file_id, code, description, channel) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [clientId, contactId, d.id, d.code, T(d.description), ch.label])).rows[0].id;
    try {
      const name = safeFileName(d);
      const url = await fileUrl(d, 600, publicBase(), name);
      let lastErr = null;
      for (let i = 0; i < ch.variants.length; i++) {
        const v = ch.variants[i];
        try {
          try { await ghlReq(c, 'POST', '/conversations/messages', { body: buildBody(v, contactId, d, url, name, false) }); }
          catch (e0) { if (v.type === 'Email' || !/→ (400|422):.*\bmessage\b[^"]{0,40}(should not be empty|is required|required|must be|empty|missing)/i.test(e0.message)) throw e0; await ghlReq(c, 'POST', '/conversations/messages', { body: buildBody(v, contactId, d, url, name, true) }); }
          await pool.query("UPDATE agent_sends SET status='enviado', channel=$1 WHERE id=$2", [i === 0 ? ch.label : `${ch.label} [${v.type}]`, ins]);
          return { ok: true };
        } catch (e) { lastErr = e; if (!/PROVIDER_NOT_SUPPORTED/.test(e.message)) break; } // solo se prueba otra forma si GHL dice que ese proveedor no aplica
      }
      throw lastErr;
    } catch (e) { await pool.query("UPDATE agent_sends SET status='error', error=$1 WHERE id=$2", [String(e.message).slice(0, 400), ins]); return { ok: false, error: e.message }; }
  }
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const FOLLOW_TAG = 'encuesty+seguimiento';
  async function agentSend(req, res) {
    const key = req.params.key;
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(key)) return res.status(404).json({ ok: false, mensaje: 'No disponible' });
    if (rateLimit('agent:' + key, 40, 60 * 1000)) return res.status(429).json({ ok: false, mensaje: 'Demasiadas solicitudes. Intenta de nuevo en un minuto.' });
    const row = (await pool.query('SELECT * FROM clients WHERE agent_key=$1', [key])).rows[0];
    if (!row) return res.status(404).json({ ok: false, mensaje: 'No disponible' });
    const t0 = Date.now();
    const contactId0 = (q) => { const v = String(q.contactId || q.contact_id || '').trim(); return /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : ''; };
    const reply = (j) => {
      // registro de TODA llamada del agente (envíen o no), para diagnosticar desde el panel
      try {
        const q = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
        const asked = [].concat(q.documentos ?? q.documento ?? q.documents ?? q.codigos ?? []).map(String).join(' ; ').slice(0, 300);
        const short = { mensaje: j.mensaje, enviados: j.enviados, fallidos: j.fallidos, no_encontrados: j.no_encontrados, ambiguos: j.ambiguos, ya_enviados_hace_poco: j.ya_enviados_hace_poco, canal: j.canal, disponibles: Array.isArray(j.disponibles) ? j.disponibles.length : undefined, pendientes: j.pendientes };
        const rawReq = JSON.stringify({ metodo: req.method, ...(Object.keys(req.query || {}).length ? { query: req.query } : {}), body: req.body && typeof req.body === 'object' ? req.body : (req.body ?? null) }, null, 2).slice(0, 4000);
        pool.query('INSERT INTO agent_calls (client_id, contact_id, asked, project, estado, ok, resp, ms, raw) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [row.id, String(q.contactId || q.contact_id || '').slice(0, 64), asked, String(q.proyecto || '').slice(0, 120), j.estado || (j.ok ? 'ok' : 'error'), !!j.ok, JSON.stringify(short), Date.now() - t0, rawReq])
          .then(() => c && contactId0(q) ? contactNameOf(c, contactId0(q)).then((n) => n && pool.query('UPDATE agent_calls SET contact_name=$1 WHERE client_id=$2 AND contact_id=$3 AND contact_name IS NULL', [n, row.id, contactId0(q)])) : null)
          .then(() => pool.query('DELETE FROM agent_calls WHERE client_id=$1 AND id < COALESCE((SELECT min(id) FROM (SELECT id FROM agent_calls WHERE client_id=$1 ORDER BY id DESC LIMIT 200) z), 0)', [row.id]))
          .catch((e) => console.error('[agente] log', e.message));
      } catch (e) { console.error('[agente] log', e.message); }
      return res.json({ ok: !!j.ok, ...j });
    };
    const c = connOf(row);
    if (!c) return reply({ ok: false, estado: 'sin_conexion', mensaje: 'No puedo enviar documentos: este negocio no tiene la conexión con GHL configurada.' });
    const src = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    const contactId = String(src.contactId || src.contact_id || '').trim();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(contactId)) return reply({ ok: false, estado: 'error', mensaje: 'Falta el id del contacto o no es válido.' });
    let raw = src.documentos ?? src.documento ?? src.documents ?? src.codigos ?? '';
    raw = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[\n;,|]+/);
    raw = raw.map((x) => x.trim()).filter(Boolean).slice(0, 10);
    if (!raw.length) return reply({ ok: false, estado: 'error', mensaje: 'Indica qué documentos quiere el cliente (códigos DOC-xx o su descripción).' });
    const docs = await sendableDocs(row.id);
    if (!docs.length) return reply({ ok: false, estado: 'sin_documentos', mensaje: 'Este negocio todavía no tiene documentos disponibles para enviar.' });
    const r = resolveRequests(raw, docs, src.proyecto);
    // sin protección anti-duplicados: si el agente pide el mismo documento otra vez, se vuelve a enviar
    const already = [];
    const base = { no_encontrados: r.notFound, ambiguos: r.ambiguous, ya_enviados_hace_poco: already.map(label) };
    if (!r.send.length) {
      const hay = !r.notFound.length && !r.ambiguous.length && already.length;
      return reply({ ok: hay, estado: hay ? 'ya_enviado' : 'nada_que_enviar', ...base,
        mensaje: hay ? 'Ese documento ya se le envió hace un momento.' : r.ambiguous.length ? 'Hay varias opciones parecidas: pregúntale al cliente cuál quiere.' : 'No encontré ese documento. Estos son los disponibles.',
        disponibles: (r.notFound.length || r.ambiguous.length) ? docs.slice(0, 20).map(label) : undefined });
    }
    let ch;
    try { ch = await detectChannel(c, contactId, src.canal); } catch (e) { console.error('[agente] canal', e.message); return reply({ ok: false, estado: 'error', ...base, mensaje: 'No pude consultar la conversación del cliente en GHL. No digas que lo enviaste: dile que un asesor se lo manda enseguida.' }); }
    if (ch.error) return reply({ ok: false, estado: 'error', ...base, mensaje: `No pude enviarlo: ${ch.error}. No digas que lo enviaste: dile que un asesor se lo manda enseguida.` });
    // Se envía y se espera el resultado real (hasta ~7 s, por el límite de 10 s de GHL) para poder decirle al agente la verdad.
    const results = [];
    const items = r.send.flatMap((g) => g.files.map((f) => ({ ...f, code: g.code, description: g.description, g })));
    const work = (async () => { for (let i = 0; i < items.length; i++) { const x = await sendOne(c, row.id, contactId, ch, items[i]); results.push({ d: items[i].g, ok: x.ok }); if (i < items.length - 1) await sleepMs(500); } })();
    // al terminar, si salió al menos un archivo: etiqueta para que GHL lo meta en el workflow de seguimiento
    work.then(async () => {
      if (!results.some((x) => x.ok)) return;
      let st = 'ok';
      try { await ghlReq(c, 'POST', `/contacts/${encodeURIComponent(contactId)}/tags`, { body: { tags: [FOLLOW_TAG] } }); }
      catch (e) { st = String(e.message).slice(0, 300); console.error('[agente] etiqueta', e.message); }
      await sleepMs(1500); // el registro de la llamada se guarda en paralelo
      await pool.query('UPDATE agent_calls SET tag=$1 WHERE id=(SELECT max(id) FROM agent_calls WHERE client_id=$2 AND contact_id=$3)', [st, row.id, contactId]).catch(() => {});
    }).catch((e) => console.error('[agente] etiqueta', e.message));
    const finished = await Promise.race([work.then(() => true), sleepMs(7000).then(() => false)]);
    const okL = r.send.filter((g) => results.some((x) => x.d === g && x.ok)).map(label), badL = r.send.filter((g) => results.some((x) => x.d === g && !x.ok)).map(label);
    const pend = r.send.filter((g) => results.filter((x) => x.d === g).length < g.files.length).map(label);
    const out = { canal: ch.label, enviados: okL, fallidos: badL, pendientes: pend, ...base };
    const n = r.send.length, nf = items.length, what = n === 1 ? (nf > 1 ? `el documento (${nf} archivos)` : 'el documento') : `los ${n} documentos (${nf} archivos)`;
    if (!finished) return reply({ ok: true, estado: 'enviando', ...out, mensaje: `Ya está en camino: se está enviando ${what} por este mismo chat (${ch.label}), uno por uno.` });
    if (!badL.length) return reply({ ok: true, estado: 'enviado', ...out, mensaje: `Ya se envió ${what} por este mismo chat (${ch.label}).` });
    if (!okL.length) return reply({ ok: false, estado: 'error', ...out, mensaje: 'No pude enviar el documento por este chat. No digas que lo enviaste: dile al cliente que un asesor se lo manda enseguida.' });
    return reply({ ok: true, estado: 'parcial', ...out, mensaje: `Se envió una parte; no pude enviar: ${badL.join('; ')}. Dile al cliente que un asesor le manda el resto enseguida.` });
  }
  app.post('/api/agente/:key/enviar', agentSend);
  app.get('/api/agente/:key/enviar', agentSend);

  // administración de la herramienta
  async function agentInfo(req, id) {
    const key = await ensureAgentKey(id);
    const sends = (await pool.query('SELECT id, contact_id, contact_name, code, description, channel, status, error, created_at FROM agent_sends WHERE client_id=$1 ORDER BY id DESC LIMIT 30', [id])).rows;
    const calls = (await pool.query('SELECT id, contact_id, contact_name, asked, project, estado, ok, resp, ms, raw, tag, created_at FROM agent_calls WHERE client_id=$1 ORDER BY id DESC LIMIT 50', [id])).rows;
    // completa los nombres que faltan (consulta a GHL una vez por contacto y los guarda)
    const crow = (await pool.query('SELECT * FROM clients WHERE id=$1', [id])).rows[0], cc = crow && connOf(crow);
    if (cc) {
      const need = [...new Set([...sends, ...calls].filter((x) => !x.contact_name && /^[A-Za-z0-9_-]{8,64}$/.test(x.contact_id || '')).map((x) => x.contact_id))].slice(0, 12);
      await Promise.all(need.map(async (cid) => {
        const n = await Promise.race([contactNameOf(cc, cid), sleepMs(6000).then(() => '')]);
        if (!n) return;
        await pool.query('UPDATE agent_sends SET contact_name=$1 WHERE client_id=$2 AND contact_id=$3', [n, id, cid]);
        await pool.query('UPDATE agent_calls SET contact_name=$1 WHERE client_id=$2 AND contact_id=$3', [n, id, cid]);
        for (const x of [...sends, ...calls]) if (x.contact_id === cid) x.contact_name = n;
      }));
    }
    return { url: `${publicBase() || baseUrl(req)}/api/agente/${key}/enviar`, sends, calls };
  }
  app.post('/api/admin/clients/:id/agent-key', adminAuth, async (req, res) => {
    await pool.query('UPDATE clients SET agent_key=$1 WHERE id=$2', [newKey(), req.params.id]);
    res.json({ ok: true, ...(await agentInfo(req, req.params.id)) });
  });
  app.put('/api/admin/files/:id/description', adminAuth, async (req, res) => {
    const d = String(req.body.description ?? '').trim().slice(0, 150);
    const r = await pool.query('UPDATE files SET description=$1 WHERE id=$2 AND question_id LIKE \'%#%\' RETURNING response_id', [d, req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'No existe' });
    const cl = (await pool.query('SELECT client_id FROM responses WHERE id=$1', [r.rows[0].response_id])).rows[0];
    if (cl) markKbDirty(cl.client_id).catch(() => {});
    res.json({ ok: true });
  });

  /* ---------- campañas: registro permanente de leads por campaña ---------- */
  // Campaña = "Opportunity Source" de una oportunidad del Embudo de Ventas. Cuando Encuesty ve por primera vez un
  // contacto con un source, lo registra en camp_leads y ese registro NO se borra nunca: si después cambia de embudo
  // o le cambian el source (llegó por otra campaña), sigue en la primera y además entra en la nueva.
  // En cada sincronización solo se actualiza la etapa: si el contacto ya no está en el Embudo de Ventas → "No potencial".
  const normSrc = (x) => T(x).replace(/\s+/g, ' ').toLowerCase();
  const hiddenOf = (row) => { try { const a = JSON.parse(row.camp_hidden || '[]'); return Array.isArray(a) ? a.map(normSrc) : []; } catch { return []; } };
  const campConn = (row) => connOf(row) || (row.ghl_token_enc && row.ghl_location_id ? { tok: dec(row.ghl_token_enc), loc: row.ghl_location_id } : null);
  const COLD = 'No potencial';
  const CAMP_MS = Number(process.env.CAMP_SYNC_MS) || 5 * 60 * 1000;
  const campRunning = new Map();
  async function syncCampaigns(row) {
    const c = campConn(row); if (!c) return;
    const pj = await ghlReq(c, 'GET', '/opportunities/pipelines', { query: { locationId: c.loc } });
    const pipes = Array.isArray(pj.pipelines) ? pj.pipelines : [];
    const main = pipes.find((p) => /embudo de ventas/i.test(p.name || '')) || pipes.find((p) => /venta/i.test(p.name || ''));
    if (!main) throw new Error('NO_MAIN: no hay un embudo llamado "Embudo de Ventas" (embudos: ' + pipes.map((p) => T(p.name)).join(', ') + ')');
    const stages = (main.stages || []).slice().sort((a, b) => (a.position || 0) - (b.position || 0));
    const stageOf = new Map(stages.map((st, i) => [st.id, { name: T(st.name), pos: i }]));
    const users = new Map(); let usersOk = true;
    try { const u = await ghlReq(c, 'GET', '/users/', { query: { locationId: c.loc } }); for (const x of u.users || []) users.set(x.id, T(x.name) || [x.firstName, x.lastName].map(T).filter(Boolean).join(' ') || T(x.email)); }
    catch { usersOk = false; }
    const opps = []; let after = null, afterId = null;
    for (let i = 0; i < 50; i++) { // hasta 5.000 oportunidades en el embudo
      const q = { location_id: c.loc, pipeline_id: main.id, limit: 100, status: 'all', ...(after ? { startAfter: after, startAfterId: afterId } : {}) };
      const j = await ghlReq(c, 'GET', '/opportunities/search', { query: q });
      const list = Array.isArray(j.opportunities) ? j.opportunities : [];
      opps.push(...list.filter((o) => !o.pipelineId || o.pipelineId === main.id));
      const m = j.meta || {};
      if (list.length < 100 || !m.startAfterId || m.startAfterId === afterId) break;
      after = m.startAfter; afterId = m.startAfterId;
    }
    const cid = (o) => T(o.contactId || (o.contact && o.contact.id));
    const ts = (v) => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d.toISOString() : new Date().toISOString(); };
    const regs = (await pool.query('SELECT * FROM camp_leads WHERE client_id=$1', [row.id])).rows;
    const have = new Set(regs.map((r) => r.campaign_key + '|' + r.contact_id));
    const oppSeen = new Set(regs.map((r) => r.opp_id).filter(Boolean));
    // 1) registrar lo nuevo (contacto + campaña que no estaba)
    for (const o of opps.slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
      const src = T(o.source).replace(/\s+/g, ' '), k = normSrc(src), ct = cid(o);
      if (!src || !ct || have.has(k + '|' + ct)) continue;
      // si esta oportunidad ya estaba registrada con otra campaña, le cambiaron el source: llegó ahora por esta
      const arrived = oppSeen.has(o.id) ? ts(o.updatedAt) : ts(o.createdAt);
      const assigned = o.assignedTo ? (users.get(o.assignedTo) || '') : '';
      await pool.query(`INSERT INTO camp_leads (client_id,campaign_key,campaign_name,contact_id,opp_id,name,assigned_id,assigned_name,arrived_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (client_id,campaign_key,contact_id) DO NOTHING`,
        [row.id, k, src, ct, o.id || '', T(o.contact && o.contact.name) || T(o.name) || 'Sin nombre', o.assignedTo || '', assigned, arrived]);
      have.add(k + '|' + ct); if (o.id) oppSeen.add(o.id);
    }
    // 2) actualizar solo la etapa de todos los registrados
    const byContact = new Map();
    for (const o of opps) { const ct = cid(o); if (!ct) continue; (byContact.get(ct) || byContact.set(ct, []).get(ct)).push(o); }
    const all = (await pool.query('SELECT * FROM camp_leads WHERE client_id=$1', [row.id])).rows;
    for (const r of all) {
      const list = byContact.get(r.contact_id) || [];
      const o = list.find((x) => x.id === r.opp_id) || list.slice().sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))[0];
      let stage = COLD, pos = 999, status = 'cold', potential = false;
      if (o) { const st = stageOf.get(o.pipelineStageId); stage = st ? st.name : 'Sin etapa'; pos = st ? st.pos : 900; status = o.status || 'open'; potential = true; }
      // el asesor solo se completa si estaba vacío (los datos del registro no cambian)
      const fillAssigned = !r.assigned_name && o && o.assignedTo && users.get(o.assignedTo) ? users.get(o.assignedTo) : null;
      if (stage !== r.stage || pos !== r.stage_pos || status !== r.status || potential !== r.potential || fillAssigned) {
        await pool.query('UPDATE camp_leads SET stage=$1, stage_pos=$2, status=$3, potential=$4, checked_at=now(), assigned_name=COALESCE($5,assigned_name), assigned_id=CASE WHEN $5::text IS NULL THEN assigned_id ELSE $6 END WHERE id=$7',
          [stage, pos, status, potential, fillAssigned, o ? o.assignedTo || '' : '', r.id]);
      }
    }
    const meta = { mainPipeline: T(main.name), stages: stages.map((x) => T(x.name)), usersOk, locationId: c.loc };
    await pool.query('UPDATE clients SET camp_synced_at=now(), camp_error=NULL, camp_meta=$1 WHERE id=$2', [JSON.stringify(meta), row.id]);
  }
  function syncCampaignsSafe(row) {
    if (campRunning.has(row.id)) return campRunning.get(row.id);
    const p = syncCampaigns(row).catch(async (e) => {
      console.error('[campañas]', row.id, e.message);
      const msg = / → (401|403)/.test(e.message) ? 'La conexión con GHL no tiene permiso para leer las oportunidades. Hay que darle al token los permisos de oportunidades y usuarios.'
        : /^NO_MAIN/.test(e.message) ? 'No encontré el "Embudo de Ventas" en GHL. Las campañas se toman de ese embudo.'
        : 'No se pudo consultar GHL en este momento. Se muestran los datos guardados; intenta de nuevo en un minuto.';
      await pool.query('UPDATE clients SET camp_error=$1 WHERE id=$2', [msg, row.id]).catch(() => {});
    }).finally(() => campRunning.delete(row.id));
    campRunning.set(row.id, p); return p;
  }
  async function campTick() { // cada 5 min: registra leads nuevos aunque nadie abra la pestaña
    const { rows } = await pool.query('SELECT * FROM clients WHERE camp_synced_at IS NULL OR camp_synced_at < now() - make_interval(secs => $1)', [CAMP_MS * 0.8 / 1000]);
    for (const row of rows) if (campConn(row)) await syncCampaignsSafe(row);
  }
  async function campaignsFor(clientId, refresh) {
    let row = (await pool.query('SELECT * FROM clients WHERE id=$1', [clientId])).rows[0]; if (!row) return null;
    if (!campConn(row)) return { connected: false, campaigns: [] };
    const age = row.camp_synced_at ? Date.now() - new Date(row.camp_synced_at).getTime() : Infinity;
    if ((refresh && age > 10 * 1000) || age > 2 * 60 * 1000) {
      await syncCampaignsSafe(row);
      row = (await pool.query('SELECT * FROM clients WHERE id=$1', [clientId])).rows[0];
    }
    let meta = {}; try { meta = JSON.parse(row.camp_meta || '{}') || {}; } catch {}
    const hidden = new Set(hiddenOf(row));
    const regs = (await pool.query('SELECT * FROM camp_leads WHERE client_id=$1 ORDER BY arrived_at DESC, id DESC', [clientId])).rows;
    const byKey = new Map(), allSources = new Map();
    for (const r of regs) {
      if (!allSources.has(r.campaign_key)) allSources.set(r.campaign_key, r.campaign_name);
      if (hidden.has(r.campaign_key)) continue;
      if (!byKey.has(r.campaign_key)) byKey.set(r.campaign_key, { key: r.campaign_key, names: new Map(), leads: [] });
      const g = byKey.get(r.campaign_key); g.names.set(r.campaign_name, (g.names.get(r.campaign_name) || 0) + 1);
      g.leads.push({ id: r.opp_id, contactId: r.contact_id, name: r.name, assigned: r.assigned_name, createdAt: r.arrived_at,
        stage: r.stage || 'Sin etapa', stagePos: r.stage_pos, pipeline: '', status: r.status, cold: !r.potential });
    }
    const campaigns = [...byKey.values()].map((g) => {
      const name = [...g.names.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const counts = {}; for (const l of g.leads) counts[l.stage] = (counts[l.stage] || 0) + 1;
      return { key: g.key, name, total: g.leads.length, last: g.leads[0] && g.leads[0].createdAt, counts, leads: g.leads };
    }).sort((a, b) => String(new Date(b.last).toISOString()).localeCompare(new Date(a.last).toISOString()));
    return { connected: true, locationId: meta.locationId || (campConn(row) || {}).loc, mainPipeline: meta.mainPipeline || '', stages: [...(meta.stages || []), COLD],
      usersOk: meta.usersOk !== false, campaigns, error: row.camp_error || undefined, stale: !!row.camp_error,
      sources: [...allSources.entries()].map(([k, n]) => ({ key: k, name: n, hidden: hidden.has(k) })).sort((a, b) => a.name.localeCompare(b.name)),
      at: row.camp_synced_at };
  }
  const campPublic = (d) => (d ? { ...d, sources: undefined } : d);
  app.get('/api/perfil/campanas', perfilAuth, async (req, res) => {
    try { res.json(campPublic(await campaignsFor(req.client.id, req.query.refresh === '1'))); }
    catch (e) { console.error(e); res.status(500).json({ error: 'Error del servidor.' }); }
  });
  app.get('/api/admin/clients/:id/campanas', adminAuth, async (req, res) => {
    try { const d = await campaignsFor(Number(req.params.id), req.query.refresh === '1'); if (!d) return res.status(404).json({ error: 'No existe' }); res.json(d); }
    catch (e) { console.error(e); res.status(500).json({ error: 'Error del servidor.' }); }
  });
  app.put('/api/admin/clients/:id/campanas/ocultas', adminAuth, async (req, res) => {
    const list = (Array.isArray(req.body.hidden) ? req.body.hidden : []).map((x) => String(x).slice(0, 200)).slice(0, 200);
    await pool.query('UPDATE clients SET camp_hidden=$1 WHERE id=$2', [JSON.stringify(list), req.params.id]);
    res.json({ ok: true });
  });

  // ¿el token de este cliente tiene los permisos necesarios? (no envía nada: solo devuelve acierto/fallo)
  app.post('/api/admin/clients/:id/ghl/permisos', adminAuth, async (req, res) => {
    const row = (await pool.query('SELECT * FROM clients WHERE id=$1', [req.params.id])).rows[0];
    const c = row && connOf(row); if (!c) return res.json({ ok: false, error: 'Este cliente no tiene la conexión con GHL configurada.' });
    const code = (e) => Number((/→ (\d{3}):/.exec(e.message) || [])[1] || 0);
    const checks = [];
    const probe = async (name, fn, okIf) => { try { await fn(); checks.push({ name, ok: true }); } catch (e) { const st = code(e); checks.push({ name, ok: okIf ? okIf(st) : false, estado: st || e.message.slice(0, 80) }); } };
    await probe('Base de conocimientos (leer y escribir las preguntas)', () => ghlReq(c, 'GET', '/knowledge-bases/', { query: { locationId: c.loc, limit: 1 } }));
    await probe('Conversaciones (ver por qué canal escribe el cliente)', () => ghlReq(c, 'GET', '/conversations/search', { query: { locationId: c.loc, limit: 1 } }));
    // sin enviar nada: contacto inexistente. Un error de validación (400/404/422) significa que el permiso existe; 401/403 que falta.
    await probe('Enviar mensajes y archivos', () => ghlReq(c, 'POST', '/conversations/messages', { body: { type: 'SMS', contactId: 'inexistente0000000000', message: 'prueba' } }), (st) => [400, 404, 422].includes(st));
    await probe('Leer oportunidades y embudos (pestaña Campañas)', () => ghlReq(c, 'GET', '/opportunities/pipelines', { query: { locationId: c.loc } }));
    await probe('Leer usuarios (a quién está asignado cada lead)', () => ghlReq(c, 'GET', '/users/', { query: { locationId: c.loc } }));
    await probe('Poner etiquetas a contactos (encuesty+seguimiento)', () => ghlReq(c, 'POST', '/contacts/inexistente0000000000/tags', { body: { tags: [FOLLOW_TAG] } }), (st) => [400, 404, 422].includes(st));
    res.json({ ok: checks.every((x) => x.ok), checks });
  });

  return { findClientByEmail, VIRTUAL, init, setBase, virtualAuth, virtualPayload, virtualSave, resolveVirtualFile, afterAnswers, markKbDirty, syncClient };
};
