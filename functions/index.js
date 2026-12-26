/**
 * Cloud Function agendada — Agenda dos Kits Chromebook
 * Escola Agrícola Municipal Carlos Heins Funke
 *
 * Roda sozinha toda sexta-feira ao meio-dia (horário de Brasília) para
 * manter as reservas recorrentes do Projeto Maker.
 *
 * Nenhuma ação manual é necessária depois do deploy — os dados vêm direto
 * do Firestore, que é alimentado pelo próprio app conforme os professores
 * agendam.
 */

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest, onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { defineSecret } = require('firebase-functions/params');

initializeApp();
const db = getFirestore();

// Código de acesso da área do gestor — validado só aqui no servidor, nunca
// enviado ao navegador (diferente do antigo VITE_GESTOR_CODE, que ficava
// visível no bundle JS do site). Configurar com
// `firebase functions:secrets:set GESTOR_CODE`.
const GESTOR_CODE = defineSecret('GESTOR_CODE');

const DIA_JS_MAP = { 1: 'Segunda', 2: 'Terça', 3: 'Quarta', 4: 'Quinta', 5: 'Sexta' };

// Reserva fixa e recorrente do Kit Vermelho: Segunda a Quinta, 5ª aula da
// manhã e 1ª da tarde, "Projeto Maker" da Ana Lúcia Steinbach. Ver
// garantirReservasProjetoMaker() — cria essas reservas automaticamente,
// sempre mantendo algumas semanas de folga à frente, sem nunca "reviver"
// um dia que tenha sido cancelado manualmente depois de criado.
const PROJETO_MAKER = {
  professorEmail: 'ana.steinbach@edu.joinville.sc.gov.br',
  area: 'Projeto Maker',
  kit: 'vermelho',
  local: 'Sala Maker',
  periodos: ['M5', 'T1'],
  diasUteis: [1, 2, 3, 4], // 1=Segunda .. 4=Quinta (getDay())
  semanasDeFolga: 6,
};

/**
 * Gatilho agendado — mantém as reservas recorrentes do Projeto Maker.
 */
exports.enviarResumoSemanal = onSchedule(
  {
    schedule: '0 12 * * 5', // sexta-feira, 12:00 (formato cron)
    timeZone: 'America/Sao_Paulo',
    region: 'southamerica-east1',
  },
  async () => {
    await garantirReservasProjetoMaker();
  }
);

/**
 * Valida o código da área do gestor e, se correto, marca a claim
 * `gestor: true` permanentemente na conta Google já logada (via
 * setCustomUserClaims, não um custom token novo — trocar de token trocaria
 * de usuário e perderia a identidade do login com Google). O frontend força
 * um refresh do ID token depois de chamar isso pra claim aparecer.
 */
exports.autenticarGestor = onCall({ secrets: [GESTOR_CODE], region: 'southamerica-east1' }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Você precisa estar logado.');
  }
  const codigo = request.data && request.data.codigo;
  if (!codigo || codigo !== GESTOR_CODE.value()) {
    throw new HttpsError('permission-denied', 'Código incorreto.');
  }
  await getAuth().setCustomUserClaims(request.auth.uid, { gestor: true });
  return { ok: true };
});

/**
 * Diagnóstico SOMENTE-LEITURA do campo `data` da coleção `reservas`.
 * Não altera nada — só lista os documentos cujo `data` não está no formato
 * "AAAA-MM-DD" (Timestamp, Date, string com hora, DD/MM/AAAA etc.), pra
 * decidir a migração com segurança.
 *
 * Uso: abrir a URL da função com ?codigo=<GESTOR_CODE> no navegador.
 */
exports.diagnosticarDatasReservas = onRequest(
  { secrets: [GESTOR_CODE], region: 'southamerica-east1' },
  async (req, res) => {
    if ((req.query.codigo || '') !== GESTOR_CODE.value()) {
      res.status(403).send('Código incorreto. Use ?codigo=<GESTOR_CODE>.');
      return;
    }

    const snap = await db.collection('reservas').get();
    const problemas = [];
    let ok = 0;

    snap.docs.forEach((d) => {
      const data = d.data();
      const valor = data.data;
      const tipo =
        valor && typeof valor === 'object'
          ? valor.constructor && valor.constructor.name
            ? valor.constructor.name
            : 'object'
          : typeof valor;
      const ehStringISO = typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor);

      if (ehStringISO) {
        ok++;
        return;
      }

      let sugestao = null;
      try {
        if (valor && typeof valor.toDate === 'function') sugestao = toISO(valor.toDate());
        else if (valor instanceof Date) sugestao = toISO(valor);
        else if (typeof valor === 'string') {
          const m = valor.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/) || null;
          if (m) sugestao = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
        }
      } catch (e) {
        sugestao = `ERRO: ${e.message}`;
      }

      // Reservas do Projeto Maker carregam a data pretendida no próprio
      // grupoId ("projeto-maker-AAAA-MM-DD") — referência confiável.
      let dataDoGrupo = null;
      const g = String(data.grupoId || '').match(/^projeto-maker-(\d{4}-\d{2}-\d{2})$/);
      if (g) dataDoGrupo = g[1];

      problemas.push({
        id: d.id,
        tipo,
        valorBruto: JSON.stringify(valor),
        diaSemana: data.diaSemana || null,
        grupoId: data.grupoId || null,
        sugestaoPeloValor: sugestao,
        sugestaoPeloGrupoId: dataDoGrupo,
      });
    });

    res.status(200).json({
      totalReservas: snap.size,
      comDataOkStringISO: ok,
      comProblema: problemas.length,
      problemas,
    });
  }
);

/**
 * Cria automaticamente as reservas fixas do "Projeto Maker" (ver
 * PROJETO_MAKER acima), sempre mantendo `semanasDeFolga` semanas de folga a
 * partir de hoje. Usa um documento de controle (`config/projetoMakerHorizonte`)
 * pra nunca reprocessar uma semana já criada — assim, se alguém cancelar um
 * dia específico manualmente (feriado, imprevisto etc.), ele não é recriado
 * sozinho na próxima execução.
 */
async function garantirReservasProjetoMaker() {
  const professora = await buscarProfessorPorEmailAdmin(PROJETO_MAKER.professorEmail);
  if (!professora) {
    console.warn('Projeto Maker: professora não encontrada pelo e-mail cadastrado — pulando criação automática.');
    return 0;
  }

  const hoje = new Date();
  const segundaAtual = segundaDaSemana(hoje);

  const controleRef = db.collection('config').doc('projetoMakerHorizonte');
  const controleSnap = await controleRef.get();
  let segundaBusca = segundaAtual;
  if (controleSnap.exists && controleSnap.data().ultimaSemanaProcessada) {
    const ultima = new Date(controleSnap.data().ultimaSemanaProcessada);
    ultima.setDate(ultima.getDate() + 7);
    if (ultima > segundaBusca) segundaBusca = ultima;
  }

  const segundaLimite = new Date(segundaAtual);
  segundaLimite.setDate(segundaAtual.getDate() + 7 * PROJETO_MAKER.semanasDeFolga);

  let criadas = 0;
  const semana = new Date(segundaBusca);
  while (semana <= segundaLimite) {
    for (const diaJs of PROJETO_MAKER.diasUteis) {
      const dt = new Date(semana);
      dt.setDate(semana.getDate() + (diaJs - 1)); // semana é sempre uma segunda-feira (getDay()===1)
      const dataISO = toISO(dt);
      const diaSemana = DIA_JS_MAP[diaJs];

      const doDiaSnap = await db.collection('reservas').where('data', '==', dataISO).get();
      const doDia = doDiaSnap.docs.map((d) => d.data());

      const batch = db.batch();
      let houveNovo = false;
      for (const periodoId of PROJETO_MAKER.periodos) {
        const jaExiste = doDia.some((r) => r.periodoId === periodoId && r.kit === PROJETO_MAKER.kit);
        if (jaExiste) continue;
        const ref = db.collection('reservas').doc();
        batch.set(ref, {
          data: dataISO,
          diaSemana,
          periodoId,
          kit: PROJETO_MAKER.kit,
          local: PROJETO_MAKER.local,
          professorId: professora.id,
          professorNome: professora.nome,
          professorArea: PROJETO_MAKER.area,
          professorEmail: professora.email,
          grupoId: `projeto-maker-${dataISO}`,
          criadoEm: FieldValue.serverTimestamp(),
        });
        houveNovo = true;
        criadas++;
      }
      if (houveNovo) await batch.commit();
    }
    await controleRef.set({ ultimaSemanaProcessada: toISO(semana) });
    semana.setDate(semana.getDate() + 7);
  }

  if (criadas > 0) console.log(`Projeto Maker: ${criadas} reserva(s) criada(s) automaticamente.`);
  return criadas;
}

async function buscarProfessorPorEmailAdmin(email) {
  const snap = await db.collection('professores').where('email', '==', email).limit(1).get();
  if (snap.empty) return null;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() };
}

function segundaDaSemana(data) {
  const d = new Date(data);
  const diaSemana = d.getDay();
  const diff = diaSemana === 0 ? -6 : 1 - diaSemana;
  d.setDate(d.getDate() + diff);
  return d;
}

function toISO(dt) {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
