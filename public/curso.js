// Fichas de cursos (clientes de tipo "academia"). Se usa en el navegador (window.CURSO) y en el servidor (require).
// Un curso se guarda con la misma estructura que un proyecto inmobiliario, para que documentos, agente y base de
// conocimiento funcionen igual. Equivalencias de campos:
//   name → Nombre del curso · duration → Duración · delivery → Próximo inicio · type → Modalidad · location → Sede
//   units[] → Grupos y horarios { type: horario, price: precio, size: cupos disponibles, note: nota }
//   payment → Inscripción y formas de pago · amenities/amenities_other → Qué incluye
//   audience → Para quién es y requisitos · syllabus → Temario · notes → Notas
(function (root) {
  const T = (v) => String(v == null ? '' : v).trim();
  const oneLine = (v) => T(v).split(/\r?\n+/).map((x) => x.trim()).filter(Boolean).join('; ');
  const CURSO = {
    MODES: ['Presencial', 'En línea en vivo', 'Grabado (a su ritmo)'],
    INCLUDES: ['Certificado o diploma', 'Materiales o insumos incluidos', 'Práctica con equipos profesionales', 'Grupos reducidos', 'Clases de recuperación', 'Acceso a las clases grabadas', 'Plataforma en línea', 'Tutorías o seguimiento personalizado', 'Pasantías o bolsa de empleo', 'Kit, herramientas o uniforme'],
    DOC_CATS: ['Brochure / Flyer', 'Temario', 'Fotos', 'Videos', 'Horarios / Calendario', 'Precios / Promociones', 'Inscripción', 'Otro'],
    isAcademia: (biz) => biz === 'academia',
    groups: (p) => (p.units || []).filter((u) => u && (T(u.type) || T(u.price) || T(u.size) || T(u.note))),
    groupTxt: (u) => `${T(u.type) || 'Grupo'}${T(u.price) ? '. Precio: ' + T(u.price) : ''}${T(u.size) ? '. Cupos disponibles: ' + T(u.size) : ''}${T(u.note) ? '. Nota: ' + T(u.note) : ''}`,
    // [etiqueta, valor] de cada dato con contenido, en orden
    lines(p) {
      const inc = [...(p.amenities || []), p.amenities_other].map(T).filter(Boolean);
      const out = [];
      const add = (l, v) => { if (T(v)) out.push([l, T(v)]); };
      add('Modalidad', p.type); add('Sede', p.location); add('Duración', p.duration); add('Próximo inicio', p.delivery);
      for (const u of CURSO.groups(p)) out.push(['Grupo y horario', CURSO.groupTxt(u)]);
      add('Inscripción y formas de pago', oneLine(p.payment));
      if (inc.length) out.push(['Qué incluye', inc.join(', ')]);
      add('Para quién es y requisitos', oneLine(p.audience)); add('Temario', oneLine(p.syllabus)); add('Notas', oneLine(p.notes));
      return out;
    },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CURSO; else root.CURSO = CURSO;
})(this);
