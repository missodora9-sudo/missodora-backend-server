import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  calculerQuantiteDisponible,
  reponsePublicationFlashDesactivee,
  construireProjectionActiveSale,
  creerCampagneBrouillon,
  archiverCampagne,
  listerCampagnes,
  lireCampagne,
} = require('./flashCampaigns.js');
const { prixParContenance } = require('./data/prixParContenance.cjs');

const dossier = path.dirname(fileURLToPath(import.meta.url));
const ADMIN = 'admin-test';

function cloner(valeur) {
  return structuredClone(valeur);
}

function creerFausseBase(documentsInitiaux = {}) {
  const docs = new Map(
    Object.entries(documentsInitiaux).map(([chemin, valeur]) => [chemin, cloner(valeur)])
  );
  const historique = [];
  let ouverte = false;

  function poser(chemin, valeur) {
    docs.set(chemin, cloner(valeur));
  }

  function lireChemin(chemin) {
    const valeur = docs.get(chemin);
    return valeur === undefined ? undefined : cloner(valeur);
  }

  function reference(collection, id) {
    return { path: `${collection}/${id}`, id, collection };
  }

  const db = {
    historique,
    aEteOuverte() {
      return ouverte;
    },
    collection(nom) {
      ouverte = true;
      return {
        doc(id) {
          if (typeof id !== 'string' || id.trim() === '') {
            throw new Error('Identifiant de document invalide');
          }
          return reference(nom, id);
        },
        async get() {
          historique.push([{ type: 'query', path: nom }]);
          const trouves = [];
          for (const [chemin, valeur] of docs) {
            const prefixe = `${nom}/`;
            if (!chemin.startsWith(prefixe)) continue;
            const id = chemin.slice(prefixe.length);
            if (id.includes('/')) continue;
            trouves.push({
              id,
              data() {
                return cloner(valeur);
              },
            });
          }
          return { docs: trouves, size: trouves.length };
        },
      };
    },
    async runTransaction(operation) {
      const operations = [];
      const enAttente = [];
      let ecritureCommencee = false;

      const transaction = {
        async get(ref) {
          if (ecritureCommencee) {
            const error = new Error('Lecture Firestore après une écriture');
            error.code = 'LECTURE_APRES_ECRITURE';
            throw error;
          }
          operations.push({ type: 'read', path: ref.path });
          const valeur = docs.get(ref.path);
          return {
            exists: valeur !== undefined,
            id: ref.id,
            data() {
              return valeur === undefined ? undefined : cloner(valeur);
            },
          };
        },
        create(ref, data) {
          ecritureCommencee = true;
          operations.push({ type: 'create', path: ref.path });
          if (docs.has(ref.path) || enAttente.some((item) => item.path === ref.path)) {
            const error = new Error('Le document existe déjà');
            error.code = 'ALREADY_EXISTS';
            throw error;
          }
          enAttente.push({ kind: 'create', path: ref.path, data: cloner(data) });
        },
        update(ref, data) {
          ecritureCommencee = true;
          operations.push({ type: 'update', path: ref.path });
          if (!docs.has(ref.path)) {
            const error = new Error('Document introuvable');
            error.code = 'NOT_FOUND';
            throw error;
          }
          enAttente.push({ kind: 'update', path: ref.path, data: cloner(data) });
        },
      };

      try {
        const resultat = await operation(transaction);
        for (const item of enAttente) {
          if (item.kind === 'create') {
            docs.set(item.path, item.data);
          } else {
            docs.set(item.path, { ...docs.get(item.path), ...item.data });
          }
        }
        historique.push(operations);
        return resultat;
      } catch (error) {
        historique.push(operations);
        throw error;
      }
    },
  };

  return { db, poser, lireChemin, historique };
}

function baseProtegee() {
  return creerFausseBase({
    'flash_sales/active_sale': {
      marqueur: 'projection-intouchable',
      stockLeft: 7,
      produitsDetail: [{ productId: '101' }],
    },
    'produits/101': {
      stock: 100,
      stockInfini: true,
    },
  });
}

function identifiants(...valeurs) {
  let index = 0;
  return () => {
    const valeur = valeurs[index];
    index += 1;
    if (!valeur) {
      throw new Error('Identifiant de test épuisé');
    }
    return valeur;
  };
}

function ligneValide(remplacement = {}) {
  return {
    productId: '101',
    contenance: '50ml',
    prixNormal: 1,
    prixFlash: 90,
    quota: 5,
    stockInfini: true,
    campaignId: 'client-pirate',
    flashId: 'ligne-pirate',
    ...remplacement,
  };
}

function demande(base, remplacement = {}) {
  return {
    db: base.db,
    adminUid: ADMIN,
    produitsDetail: [ligneValide()],
    dureeHeures: 24,
    genererIdentifiant: identifiants('campagne-1', 'flash-campagne-1', 'flash-ligne-1'),
    ...remplacement,
  };
}

async function rejet(promesse) {
  try {
    await promesse;
  } catch (error) {
    return error;
  }
  throw new Error('Une erreur était attendue');
}

function verifierZoneIntouchable(base) {
  assert.deepEqual(base.lireChemin('flash_sales/active_sale'), {
    marqueur: 'projection-intouchable',
    stockLeft: 7,
    produitsDetail: [{ productId: '101' }],
  });
  assert.deepEqual(base.lireChemin('produits/101'), {
    stock: 100,
    stockInfini: true,
  });
}

function operationsSansLectureApresEcriture(operations) {
  const premiereEcriture = operations.findIndex(
    (operation) => operation.type === 'create' || operation.type === 'update'
  );
  if (premiereEcriture === -1) return;
  const lectureApres = operations.slice(premiereEcriture + 1).some(
    (operation) => operation.type === 'read'
  );
  assert.equal(lectureApres, false);
}

test('la publication répond 409 sans base de données', () => {
  const reponse = reponsePublicationFlashDesactivee();
  assert.equal(reponse.status, 409);
  assert.equal(reponse.body.error, 'PUBLICATION_FLASH_DESACTIVEE');
  assert.equal(typeof reponse.body.message, 'string');
});

test('un brouillon ne fabrique pas de projection', () => {
  assert.throws(
    () => construireProjectionActiveSale({
      status: 'draft',
      published: false,
      campaignId: 'campagne-1',
    }),
    (error) => error.code === 'PROJECTION_REFUSEE'
  );
});

test('les droits administrateur sont exigés avant tout accès', async () => {
  const appels = [];
  const operations = [
    () => creerCampagneBrouillon({
      db: { collection() { appels.push('create'); } },
      adminUid: '   ',
      produitsDetail: [ligneValide()],
      dureeHeures: 24,
    }),
    () => archiverCampagne({
      db: { collection() { appels.push('close'); } },
      adminUid: '',
      campaignId: 'campagne-1',
    }),
    () => listerCampagnes({
      db: { collection() { appels.push('list'); } },
      adminUid: null,
    }),
    () => lireCampagne({
      db: { collection() { appels.push('read'); } },
      adminUid: undefined,
      campaignId: 'campagne-1',
    }),
  ];

  for (const operation of operations) {
    const error = await rejet(operation());
    assert.equal(error.code, 'ADMIN_REQUIS');
    assert.equal(error.status, 403);
  }
  assert.deepEqual(appels, []);
});

test('crée un brouillon avec le prix officiel et sans publier', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [
      ligneValide({ contenance: '50ml', quota: 5, prixFlash: 90, prixNormal: 1 }),
      ligneValide({
        productId: '102',
        contenance: '100ml',
        quota: 0,
        prixFlash: 100,
        prixNormal: 999,
      }),
    ],
    genererIdentifiant: identifiants(
      'campagne-1',
      'flash-campagne-1',
      'flash-ligne-1',
      'flash-ligne-2'
    ),
  }));

  const prix50 = prixParContenance['DUBAI OUD ROYAL']['50ml'];
  const prix100 = prixParContenance['MIDNIGHT OUD NOIR']['100ml'];

  assert.equal(campagne.campaignId, 'campagne-1');
  assert.equal(campagne.flashId, 'flash-campagne-1');
  assert.equal(campagne.status, 'draft');
  assert.equal(campagne.published, false);
  assert.equal(campagne.endTimestamp, null);
  assert.equal(campagne.dureeHeures, 24);
  assert.equal(campagne.createdBy, ADMIN);
  assert.equal(campagne.produitsDetail[0].prixNormal, prix50);
  assert.equal(campagne.produitsDetail[0].prixFlash, 90);
  assert.equal(campagne.produitsDetail[0].quotaInitial, 5);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(calculerQuantiteDisponible(campagne.produitsDetail[0]), 5);
  assert.equal(campagne.produitsDetail[0].flashId, 'flash-ligne-1');
  assert.equal(campagne.produitsDetail[1].prixNormal, prix100);
  assert.equal(campagne.produitsDetail[1].quotaInitial, 0);
  assert.equal(calculerQuantiteDisponible(campagne.produitsDetail[1]), 0);
  assert.equal(campagne.produitsDetail[0].stockInfini, undefined);
  assert.notEqual(prix50, 1);

  const stockee = base.lireChemin('flash_sale_campaigns/campagne-1');
  assert.deepEqual(stockee, campagne);
  assert.deepEqual(base.historique[0].map((operation) => operation.type), ['read', 'create']);
  operationsSansLectureApresEcriture(base.historique[0]);
  verifierZoneIntouchable(base);
});

test('refuse les données invalides sans écrire', async () => {
  const cas = [
    {
      code: 'PRODUIT_INCONNU',
      produitsDetail: [ligneValide({ productId: '999999' })],
    },
    {
      code: 'CONTENANCE_MANQUANTE',
      produitsDetail: [ligneValide({ contenance: '' })],
    },
    {
      code: 'CONTENANCE_NON_TARIFEE',
      produitsDetail: [ligneValide({ contenance: '200ml' })],
    },
    {
      code: 'PRIX_FLASH_INVALIDE',
      produitsDetail: [ligneValide({
        prixFlash: prixParContenance['DUBAI OUD ROYAL']['50ml'],
      })],
    },
    {
      code: 'PRIX_FLASH_INVALIDE',
      produitsDetail: [ligneValide({ prixFlash: 0 })],
    },
    {
      code: 'PRIX_FLASH_INVALIDE',
      produitsDetail: [ligneValide({ prixFlash: -5 })],
    },
    {
      code: 'QUOTA_INVALIDE',
      produitsDetail: [ligneValide({ quota: -1 })],
    },
    {
      code: 'QUOTA_INVALIDE',
      produitsDetail: [ligneValide({ quota: 1.5 })],
    },
    {
      code: 'QUOTA_ABSENT',
      produitsDetail: [(() => {
        const article = ligneValide();
        delete article.quota;
        return article;
      })()],
    },
    {
      code: 'STOCK_LEFT_INTERDIT',
      produitsDetail: [ligneValide({ stockLeft: 5 })],
    },
    {
      code: 'PRODUIT_DUPLIQUE',
      produitsDetail: [ligneValide(), ligneValide({ quota: 2, prixFlash: 80 })],
    },
    {
      code: 'DUREE_INVALIDE',
      produitsDetail: [ligneValide()],
      dureeHeures: 1.5,
    },
    {
      code: 'DUREE_INVALIDE',
      produitsDetail: [ligneValide()],
      dureeHeures: undefined,
    },
    {
      code: 'AUCUN_PRODUIT',
      produitsDetail: [],
    },
  ];

  for (const casUnitaire of cas) {
    const base = baseProtegee();
    const error = await rejet(creerCampagneBrouillon(demande(base, casUnitaire)));
    assert.equal(error.code, casUnitaire.code, casUnitaire.code);
    assert.equal(error.status, 400);
    assert.equal(base.db.aEteOuverte(), false);
    assert.equal(base.lireChemin('flash_sale_campaigns/campagne-1'), undefined);
    verifierZoneIntouchable(base);
  }
});

test('les fractions de centime sont refusées et 149.99 reste accepté', async () => {
  const prixOfficiel = prixParContenance['DUBAI OUD ROYAL']['100ml'];
  assert.equal(prixOfficiel, 149.99);

  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [ligneValide({
      contenance: '100ml',
      prixFlash: 149.98,
      quota: 1,
    })],
    genererIdentifiant: identifiants('campagne-centimes', 'flash-centimes', 'ligne-centimes'),
  }));

  assert.equal(campagne.produitsDetail[0].prixNormal, 149.99);
  assert.equal(campagne.produitsDetail[0].prixFlash, 149.98);
  assert.equal(campagne.status, 'draft');
  verifierZoneIntouchable(base);

  for (const prixFlash of [10.129, 149.984]) {
    const baseRefus = baseProtegee();
    const error = await rejet(creerCampagneBrouillon(demande(baseRefus, {
      produitsDetail: [ligneValide({
        contenance: '100ml',
        prixFlash,
        quota: 1,
      })],
    })));
    assert.equal(error.code, 'PRIX_FLASH_INVALIDE', String(prixFlash));
    assert.equal(error.status, 400);
    assert.equal(baseRefus.db.aEteOuverte(), false);
    verifierZoneIntouchable(baseRefus);
  }
});

test('une durée absente est refusée', async () => {
  const base = baseProtegee();
  const error = await rejet(creerCampagneBrouillon(demande(base, {
    dureeHeures: undefined,
  })));
  assert.equal(error.code, 'DUREE_INVALIDE');
  assert.equal(error.status, 400);
  assert.equal(base.db.aEteOuverte(), false);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-1'), undefined);
  verifierZoneIntouchable(base);
});

test('deux contenances du même produit restent deux quotas', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [
      ligneValide({ contenance: '30ml', quota: 2, prixFlash: 40 }),
      ligneValide({ contenance: '100ml', quota: 4, prixFlash: 120 }),
    ],
    genererIdentifiant: identifiants(
      'campagne-tailles',
      'flash-tailles',
      'ligne-30',
      'ligne-100'
    ),
  }));

  assert.equal(campagne.produitsDetail[0].prixNormal, prixParContenance['DUBAI OUD ROYAL']['30ml']);
  assert.equal(campagne.produitsDetail[1].prixNormal, prixParContenance['DUBAI OUD ROYAL']['100ml']);
  assert.equal(campagne.produitsDetail[0].quotaInitial, 2);
  assert.equal(campagne.produitsDetail[1].quotaInitial, 4);
  verifierZoneIntouchable(base);
});

test('un identifiant existant n\'est ni écrasé ni réutilisé', async () => {
  const base = baseProtegee();
  const origine = {
    campaignId: 'existant',
    status: 'draft',
    marqueur: 'origine',
    produitsDetail: [],
  };
  base.poser('flash_sale_campaigns/existant', origine);

  const error = await rejet(creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('existant', 'flash-existant', 'ligne-existant'),
  })));

  assert.equal(error.code, 'CAMPAGNE_DEJA_EXISTANTE');
  assert.equal(error.status, 409);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/existant'), origine);
  assert.deepEqual(base.historique[0].map((operation) => operation.type), ['read']);
  operationsSansLectureApresEcriture(base.historique[0]);
  verifierZoneIntouchable(base);
});

test('archive un brouillon sans le supprimer, puis n\'écrit plus', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base));

  const fermeture = await archiverCampagne({
    db: base.db,
    adminUid: ADMIN,
    campaignId: campagne.campaignId,
  });

  assert.equal(fermeture.dejaFermee, false);
  assert.equal(fermeture.campagne.status, 'closed');
  assert.equal(fermeture.campagne.published, false);
  assert.equal(fermeture.campagne.closedBy, ADMIN);
  assert.equal(fermeture.campagne.campaignId, 'campagne-1');
  assert.equal(fermeture.campagne.produitsDetail.length, 1);
  assert.ok(fermeture.campagne.closedAt instanceof Date);

  const apresFermeture = base.lireChemin('flash_sale_campaigns/campagne-1');
  assert.equal(apresFermeture.status, 'closed');
  assert.deepEqual(
    base.historique[1].map((operation) => operation.type),
    ['read', 'update']
  );
  operationsSansLectureApresEcriture(base.historique[1]);

  const seconde = await archiverCampagne({
    db: base.db,
    adminUid: ADMIN,
    campaignId: campagne.campaignId,
  });

  assert.equal(seconde.dejaFermee, true);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-1'), apresFermeture);
  assert.deepEqual(base.historique[2].map((operation) => operation.type), ['read']);
  verifierZoneIntouchable(base);
});

test('une campagne qui n\'est pas un brouillon n\'est pas réécrite', async () => {
  const base = baseProtegee();
  const active = {
    campaignId: 'deja-active',
    status: 'active',
    published: true,
    marqueur: 'ne-pas-toucher',
  };
  base.poser('flash_sale_campaigns/deja-active', active);

  const error = await rejet(archiverCampagne({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'deja-active',
  }));

  assert.equal(error.code, 'STATUT_CAMPAGNE_NON_FERMABLE');
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/deja-active'), active);
  assert.deepEqual(base.historique[0].map((operation) => operation.type), ['read']);
  verifierZoneIntouchable(base);
});

test('la lecture et la liste restent limitées aux campagnes', async () => {
  const base = baseProtegee();
  await creerCampagneBrouillon(demande(base));

  const liste = await listerCampagnes({ db: base.db, adminUid: ADMIN });
  const detail = await lireCampagne({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'campagne-1',
  });

  assert.equal(liste.length, 1);
  assert.equal(liste[0].campaignId, 'campagne-1');
  assert.equal(detail.status, 'draft');
  assert.equal(
    base.historique.some((operations) => operations.some(
      (operation) => operation.path === 'flash_sales' || operation.path === 'produits'
    )),
    false
  );
  verifierZoneIntouchable(base);

  const absente = await rejet(lireCampagne({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'inconnue',
  }));
  assert.equal(absente.code, 'CAMPAGNE_INTROUVABLE');
  assert.equal(absente.status, 404);
});

test('les routes admin et la publication sont bien branchées dans server.js', () => {
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const debut = source.indexOf('// ⚡ GESTION DES VENTES FLASH (ADMIN)');
  const fin = source.indexOf('// 📊 STATISTIQUES ADMIN');
  assert.ok(debut > 0 && fin > debut);
  const bloc = source.slice(debut, fin);

  const routesAdmin = [
    "app.post('/admin/flash-sale', requireAdmin",
    "app.post('/admin/flash-campaigns', requireAdmin",
    "app.get('/admin/flash-campaigns', requireAdmin",
    "app.get('/admin/flash-campaigns/:campaignId', requireAdmin",
    "app.post('/admin/flash-campaigns/:campaignId/close', requireAdmin",
  ];

  for (const route of routesAdmin) {
    assert.equal(bloc.includes(route), true, route);
  }

  const publication = bloc.slice(
    bloc.indexOf("app.post('/admin/flash-sale'"),
    bloc.indexOf("app.post('/admin/flash-campaigns'")
  );
  assert.equal(publication.includes('reponsePublicationFlashDesactivee'), true);
  assert.equal(publication.includes('active_sale'), false);
  assert.equal(publication.includes('.collection('), false);
  assert.equal(publication.includes('runTransaction'), false);
  assert.equal(publication.includes('db'), false);

  const nouvellesRoutes = bloc.slice(
    bloc.indexOf("app.post('/admin/flash-campaigns'"),
    bloc.indexOf("app.delete('/admin/flash-sale'")
  );
  assert.equal(nouvellesRoutes.includes('active_sale'), false);
  assert.equal(nouvellesRoutes.includes('flash_sales'), false);

  const moduleSource = fs.readFileSync(path.join(dossier, 'flashCampaigns.js'), 'utf8');
  assert.equal(moduleSource.includes('active_sale'), false);
  assert.equal(moduleSource.includes('flash_sales'), false);
  assert.equal(moduleSource.includes('prod.prix'), false);
  assert.equal(moduleSource.includes('.delete('), false);
  assert.equal(moduleSource.includes('prixParContenance.cjs'), true);
});
