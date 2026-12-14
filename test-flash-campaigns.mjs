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
  publierCampagneBrouillon,
  retirerProjectionFlash,
  deciderConsommationFlash,
  deciderLiberationFlash,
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
  const versions = new Map();
  const historique = [];
  let ouverte = false;
  let enVol = 0;
  let conflits = 0;
  let ecritureInterdite = null;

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

  function documentsDe(collection) {
    const trouves = [];
    const prefixe = `${collection}/`;
    for (const [chemin, valeur] of docs) {
      if (!chemin.startsWith(prefixe)) continue;
      const id = chemin.slice(prefixe.length);
      if (id.includes('/')) continue;
      trouves.push({ chemin, id, valeur });
    }
    return trouves;
  }

  function signatureRequete(requete) {
    return documentsDe(requete.collection)
      .filter((doc) => doc.valeur?.[requete.champ] === requete.valeur)
      .map((doc) => `${doc.id}@${versions.get(doc.chemin) || 0}`)
      .sort()
      .join('|');
  }

  function pause() {
    return new Promise((resolve) => {
      setImmediate(resolve);
    });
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
        where(champ, operateur, valeur) {
          if (operateur !== '==') {
            throw new Error('Opérateur de test non pris en charge');
          }
          return {
            estRequete: true,
            path: nom,
            collection: nom,
            champ,
            valeur,
          };
        },
        async get() {
          historique.push([{ type: 'query', path: nom }]);
          const trouves = documentsDe(nom).map((doc) => ({
            id: doc.id,
            data() {
              return cloner(doc.valeur);
            },
          }));
          return { docs: trouves, size: trouves.length };
        },
      };
    },
    async runTransaction(operation) {
      enVol += 1;
      try {
        await pause();
        for (let essai = 0; essai < 5; essai += 1) {
          const operations = [];
          const enAttente = [];
          const versionsLues = new Map();
          const requetesLues = [];
          let ecritureCommencee = false;

          const transaction = {
            async get(cible) {
              if (ecritureCommencee) {
                const error = new Error('Lecture Firestore après une écriture');
                error.code = 'LECTURE_APRES_ECRITURE';
                throw error;
              }
              await pause();
              if (cible && cible.estRequete) {
                operations.push({ type: 'read', path: cible.path });
                const trouves = documentsDe(cible.collection)
                  .filter((doc) => doc.valeur?.[cible.champ] === cible.valeur);
                for (const doc of trouves) {
                  versionsLues.set(doc.chemin, versions.get(doc.chemin) || 0);
                }
                requetesLues.push({
                  collection: cible.collection,
                  champ: cible.champ,
                  valeur: cible.valeur,
                  signature: signatureRequete(cible),
                });
                return {
                  empty: trouves.length === 0,
                  size: trouves.length,
                  docs: trouves.map((doc) => ({
                    id: doc.id,
                    data() {
                      return cloner(doc.valeur);
                    },
                  })),
                };
              }
              operations.push({ type: 'read', path: cible.path });
              versionsLues.set(cible.path, versions.get(cible.path) || 0);
              const valeur = docs.get(cible.path);
              return {
                exists: valeur !== undefined,
                id: cible.id,
                data() {
                  return valeur === undefined ? undefined : cloner(valeur);
                },
              };
            },
            create(ref, data) {
              if (ecritureInterdite === 'create') {
                ecritureInterdite = null;
                const error = new Error('Écriture interrompue');
                error.code = 'ECRITURE_INTERROMPUE';
                throw error;
              }
              ecritureCommencee = true;
              operations.push({ type: 'create', path: ref.path });
              if (docs.has(ref.path) || enAttente.some((item) => item.path === ref.path)) {
                const error = new Error('Le document existe déjà');
                error.code = 'ALREADY_EXISTS';
                throw error;
              }
              enAttente.push({ kind: 'create', path: ref.path, data: cloner(data) });
            },
            set(ref, data) {
              if (ecritureInterdite === 'set') {
                ecritureInterdite = null;
                const error = new Error('Écriture interrompue');
                error.code = 'ECRITURE_INTERROMPUE';
                throw error;
              }
              ecritureCommencee = true;
              operations.push({ type: 'set', path: ref.path });
              enAttente.push({ kind: 'set', path: ref.path, data: cloner(data) });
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
            delete(ref) {
              ecritureCommencee = true;
              operations.push({ type: 'delete', path: ref.path });
              enAttente.push({ kind: 'delete', path: ref.path });
            },
          };

          let resultat;
          try {
            resultat = await operation(transaction);
          } catch (error) {
            historique.push(operations);
            throw error;
          }

          if (enVol > 1) {
            await pause();
          }

          const conflit = requetesLues.some((requete) => (
            signatureRequete(requete) !== requete.signature
          )) || [...versionsLues].some(([chemin, version]) => (
            (versions.get(chemin) || 0) !== version
          ));

          if (conflit) {
            conflits += 1;
            operations.push({ type: 'conflict', path: 'transaction' });
            historique.push(operations);
            continue;
          }

          for (const item of enAttente) {
            if (item.kind === 'delete') {
              docs.delete(item.path);
            } else if (item.kind === 'update') {
              docs.set(item.path, { ...docs.get(item.path), ...item.data });
            } else {
              docs.set(item.path, item.data);
            }
            versions.set(item.path, (versions.get(item.path) || 0) + 1);
          }
          historique.push(operations);
          return resultat;
        }

        const error = new Error('Transaction abandonnée après plusieurs conflits');
        error.code = 'TRANSACTION_CONFLIT';
        throw error;
      } finally {
        enVol -= 1;
      }
    },
  };

  return {
    db,
    poser,
    lireChemin,
    historique,
    lireConflits() {
      return conflits;
    },
    interrompreProchaineEcriture(type) {
      ecritureInterdite = type;
    },
  };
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
  verifierStockIntact(base);
}

function verifierStockIntact(base) {
  assert.deepEqual(base.lireChemin('produits/101'), {
    stock: 100,
    stockInfini: true,
  });
  assert.equal(
    base.historique.some((operations) => operations.some((operation) => (
      String(operation.path || '').startsWith('produits')
      || String(operation.path || '').startsWith('stock')
    ))),
    false
  );
}

function operationsSansLectureApresEcriture(operations) {
  const premiereEcriture = operations.findIndex(
    (operation) => (
      operation.type === 'create'
      || operation.type === 'update'
      || operation.type === 'set'
      || operation.type === 'delete'
    )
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
    () => publierCampagneBrouillon({
      db: { collection() { appels.push('publish'); } },
      adminUid: ' ',
      campaignId: 'campagne-1',
    }),
    () => retirerProjectionFlash({
      db: { collection() { appels.push('delete'); } },
      adminUid: '',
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

function publier(base, campaignId, maintenantMs = 1_700_000_000_000) {
  return publierCampagneBrouillon({
    db: base.db,
    adminUid: ADMIN,
    campaignId,
    maintenantMs,
  });
}

test('publie un brouillon avec une date serveur et la projection exacte', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base));
  const instant = 1_700_000_000_000;
  const fin = instant + 24 * 60 * 60 * 1000;

  const resultat = await publier(base, campagne.campaignId, instant);

  assert.equal(resultat.campagne.status, 'active');
  assert.equal(resultat.campagne.published, true);
  assert.equal(resultat.campagne.endTimestamp, fin);
  assert.equal(resultat.campagne.publishedBy, ADMIN);
  assert.equal(resultat.campagne.publishedAt.getTime(), instant);
  assert.equal(resultat.campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(resultat.campagne.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(resultat.campagne.produitsDetail[0].quotaInitial, campagne.produitsDetail[0].quotaInitial);
  assert.deepEqual(resultat.projection, construireProjectionActiveSale(resultat.campagne));
  assert.deepEqual(Object.keys(resultat.projection).sort(), ['campaignId', 'endTimestamp', 'produitsDetail']);
  assert.deepEqual(
    Object.keys(resultat.projection.produitsDetail[0]).sort(),
    ['contenance', 'flashId', 'prixFlash', 'productId']
  );
  assert.equal(resultat.projection.produitsDetail[0].quotaInitial, undefined);
  assert.equal(resultat.projection.produitsDetail[0].quantiteReservee, undefined);
  assert.equal(resultat.projection.produitsDetail[0].quantiteConsommee, undefined);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-1'), resultat.projection);

  const stockee = base.lireChemin('flash_sale_campaigns/campagne-1');
  assert.equal(stockee.status, 'active');
  assert.equal(stockee.endTimestamp, fin);
  assert.equal(stockee.produitsDetail[0].quantiteReservee, 0);
  assert.deepEqual(
    base.historique.at(-1).map((operation) => operation.type),
    ['read', 'read', 'read', 'update', 'create']
  );
  verifierZoneIntouchable(base);
  operationsSansLectureApresEcriture(base.historique.at(-1));
  verifierStockIntact(base);
});

test('une campagne fermée, déjà publiée ou seconde active n\'est pas réécrite', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base));
  await archiverCampagne({
    db: base.db,
    adminUid: ADMIN,
    campaignId: campagne.campaignId,
  });
  const fermee = base.lireChemin('flash_sale_campaigns/campagne-1');

  const fermeture = await rejet(publier(base, campagne.campaignId));
  assert.equal(fermeture.code, 'CAMPAGNE_FERMEE_NON_PUBLIABLE');
  assert.equal(fermeture.status, 409);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-1'), fermee);
  assert.deepEqual(base.historique.at(-1).map((operation) => operation.type), ['read', 'read', 'read']);
  verifierZoneIntouchable(base);

  const brouillon = await creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('campagne-2', 'flash-campagne-2', 'flash-ligne-2'),
  }));
  const premiere = await publier(base, brouillon.campaignId);
  const fin = premiere.campagne.endTimestamp;
  const republication = await rejet(publier(base, brouillon.campaignId, fin));
  assert.equal(republication.code, 'CAMPAGNE_DEJA_PUBLIEE');
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-2').endTimestamp, fin);
  assert.deepEqual(base.historique.at(-1).map((operation) => operation.type), ['read', 'read', 'read']);

  const autre = await creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('campagne-3', 'flash-campagne-3', 'flash-ligne-3'),
  }));
  const concurrence = await rejet(publier(base, autre.campaignId));
  assert.equal(concurrence.code, 'COMBINAISON_DEJA_ACTIVE');
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-3').status, 'draft');
  assert.equal(base.lireChemin('flash_sales/campagne-3'), undefined);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-2').endTimestamp, fin);
  assert.deepEqual(
    base.lireChemin('flash_sale_campaigns/campagne-2').produitsDetail,
    premiere.campagne.produitsDetail
  );
  assert.equal(base.lireChemin('flash_sales/campagne-2').campaignId, 'campagne-2');
  verifierZoneIntouchable(base);
});

test('deux publications simultanées de la même combinaison n\'en activent qu\'une', async () => {
  const base = baseProtegee();
  const premiere = await creerCampagneBrouillon(demande(base));
  const seconde = await creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('campagne-2', 'flash-campagne-2', 'flash-ligne-2'),
  }));

  const course = await Promise.allSettled([
    publier(base, premiere.campaignId),
    publier(base, seconde.campaignId),
  ]);
  const reussites = course.filter((item) => item.status === 'fulfilled');
  const echecs = course.filter((item) => item.status === 'rejected');

  assert.equal(reussites.length, 1);
  assert.equal(echecs.length, 1);
  assert.equal(echecs[0].reason.code, 'COMBINAISON_DEJA_ACTIVE');
  assert.ok(base.lireConflits() >= 1);

  const actives = ['campagne-1', 'campagne-2'].filter((id) => {
    const campagne = base.lireChemin(`flash_sale_campaigns/${id}`);
    return campagne.status === 'active' && campagne.published === true;
  });
  assert.deepEqual(actives, [reussites[0].value.campagne.campaignId]);
  const gagnante = reussites[0].value.campagne.campaignId;
  const perdante = gagnante === 'campagne-1' ? 'campagne-2' : 'campagne-1';
  assert.equal(base.lireChemin(`flash_sale_campaigns/${perdante}`).status, 'draft');
  assert.equal(base.lireChemin(`flash_sales/${perdante}`), undefined);
  assert.equal(base.lireChemin(`flash_sales/${gagnante}`).campaignId, gagnante);
  assert.equal(base.lireChemin(`flash_sales/${gagnante}`).produitsDetail[0].quotaInitial, undefined);
  verifierZoneIntouchable(base);
});

test('le retrait vise une seule projection et laisse active_sale intacte', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base));
  const instant = 1_700_000_000_000;
  await publier(base, campagne.campaignId, instant);
  const avantCampagne = base.lireChemin('flash_sale_campaigns/campagne-1');
  const projection = base.lireChemin('flash_sales/campagne-1');

  const reserve = await rejet(retirerProjectionFlash({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'active_sale',
  }));
  assert.equal(reserve.code, 'IDENTIFIANT_RESERVE');
  assert.equal(reserve.status, 409);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-1'), projection);
  verifierZoneIntouchable(base);

  const enCours = await rejet(retirerProjectionFlash({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'campagne-1',
    maintenantMs: instant + 60_000,
  }));
  assert.equal(enCours.code, 'PROJECTION_PROTEGEE');
  assert.equal(enCours.status, 409);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-1'), projection);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-1'), avantCampagne);
  assert.deepEqual(base.historique.at(-1).map((operation) => operation.type), ['read', 'read']);
  verifierZoneIntouchable(base);

  const resultat = await retirerProjectionFlash({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'campagne-1',
    maintenantMs: avantCampagne.endTimestamp,
  });
  assert.equal(resultat.supprimee, true);
  assert.equal(base.lireChemin('flash_sales/campagne-1'), undefined);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-1'), avantCampagne);
  assert.deepEqual(base.historique.at(-1).map((operation) => operation.type), ['read', 'read', 'delete']);
  verifierZoneIntouchable(base);

  const autre = baseProtegee();
  autre.poser('flash_sales/campagne-autre', { campaignId: 'campagne-autre', endTimestamp: instant });
  await retirerProjectionFlash({
    db: autre.db,
    adminUid: ADMIN,
    campaignId: 'campagne-1',
  });
  assert.deepEqual(autre.lireChemin('flash_sales/campagne-autre'), {
    campaignId: 'campagne-autre',
    endTimestamp: instant,
  });
  verifierZoneIntouchable(autre);
});

test('une durée stockée illisible ne publie pas', async () => {
  const base = baseProtegee();
  base.poser('flash_sale_campaigns/duree-fausse', {
    campaignId: 'duree-fausse',
    status: 'draft',
    published: false,
    dureeHeures: 0,
    produitsDetail: [{ productId: '101', contenance: '50ml', quotaInitial: 1, quantiteReservee: 0, quantiteConsommee: 0 }],
  });

  const error = await rejet(publier(base, 'duree-fausse'));
  assert.equal(error.code, 'DUREE_INVALIDE');
  assert.equal(error.status, 400);
  assert.equal(base.lireChemin('flash_sale_campaigns/duree-fausse').status, 'draft');
  verifierZoneIntouchable(base);
});

function ligneQuota(quantiteReservee, quantiteConsommee) {
  return {
    productId: '101',
    contenance: '50ml',
    quotaInitial: 5,
    quantiteReservee,
    quantiteConsommee,
    prixFlash: 90,
    prixNormal: 99.99,
  };
}

function poserActive(base, id, champs = {}) {
  const document = {
    campaignId: id,
    flashId: `flash-${id}`,
    status: 'active',
    published: champs.published !== false,
    dureeHeures: 24,
    produitsDetail: champs.produitsDetail || [ligneQuota(2, 1)],
    publishedBy: 'autre-admin',
  };
  if (Object.prototype.hasOwnProperty.call(champs, 'endTimestamp')) {
    document.endTimestamp = champs.endTimestamp;
  }
  base.poser(`flash_sale_campaigns/${id}`, document);
}

test('une campagne expirée reste intacte et sa combinaison redevient publiable', async () => {
  const base = baseProtegee();
  const instant = 1_700_000_000_000;
  const produits = [ligneQuota(2, 1)];
  poserActive(base, 'expiree', { endTimestamp: instant - 1, produitsDetail: produits });
  poserActive(base, 'non-publiee', {
    endTimestamp: instant - 1,
    published: false,
    produitsDetail: [ligneQuota(4, 0)],
  });
  base.poser('flash_sale_reservations/tentative-1', {
    status: 'reserved',
    campaignId: 'expiree',
    marqueur: 'reservation-intacte',
  });
  const brouillon = await creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('campagne-nouvelle', 'flash-nouvelle', 'ligne-nouvelle'),
  }));

  const resultat = await publier(base, brouillon.campaignId, instant);
  const expiree = base.lireChemin('flash_sale_campaigns/expiree');

  assert.equal(expiree.status, 'active');
  assert.equal(expiree.published, true);
  assert.equal(expiree.endTimestamp, instant - 1);
  assert.equal(expiree.closedBy, undefined);
  assert.deepEqual(expiree.produitsDetail, produits);
  assert.equal(base.lireChemin('flash_sale_campaigns/non-publiee').status, 'active');
  assert.deepEqual(
    base.lireChemin('flash_sale_reservations/tentative-1'),
    { status: 'reserved', campaignId: 'expiree', marqueur: 'reservation-intacte' }
  );
  assert.equal(resultat.campagne.status, 'active');
  assert.equal(resultat.campagne.endTimestamp, instant + 24 * 60 * 60 * 1000);
  assert.equal(base.lireChemin('flash_sales/campagne-nouvelle').campaignId, 'campagne-nouvelle');
  assert.equal(base.lireChemin('flash_sales/expiree'), undefined);
  verifierZoneIntouchable(base);
  assert.deepEqual(
    base.historique.at(-1).map((operation) => operation.type),
    ['read', 'read', 'read', 'update', 'create']
  );
  operationsSansLectureApresEcriture(base.historique.at(-1));
  verifierStockIntact(base);

  const reservation = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'tentative-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 9000,
    campaignId: 'expiree',
    paymentIntentId: 'pi_expiree',
    lignes: [{ productId: '101', contenance: '50ml', quantite: 1 }],
  };
  const consommation = deciderConsommationFlash({
    reservation,
    campagne: expiree,
    uid: reservation.uid,
    commandeId: reservation.commandeId,
    attemptId: reservation.attemptId,
    paymentIntentId: reservation.paymentIntentId,
    montantRecu: 9000,
    currency: 'eur',
    identiteVerifiee: true,
    campaignIdAttendu: 'expiree',
    documentCampaignId: 'expiree',
  });
  const liberation = deciderLiberationFlash({
    reservation,
    campagne: expiree,
    uid: reservation.uid,
    commandeId: reservation.commandeId,
    attemptId: reservation.attemptId,
    paymentIntentId: reservation.paymentIntentId,
    montantIntent: 9000,
    currency: 'eur',
    identiteVerifiee: true,
    campaignIdAttendu: 'expiree',
    documentCampaignId: 'expiree',
  });

  assert.equal(consommation.action, 'consommer');
  assert.equal(consommation.produitsDetail[0].quantiteReservee, 1);
  assert.equal(consommation.produitsDetail[0].quantiteConsommee, 2);
  assert.equal(liberation.action, 'liberer');
  assert.equal(liberation.produitsDetail[0].quantiteReservee, 1);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/expiree').produitsDetail, produits);
});

test('les décideurs flash exigent une identité vérifiée et la même campagne', () => {
  const campagne = {
    campaignId: 'campagne-1',
    produitsDetail: [ligneQuota(1, 0)],
  };
  const reservation = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'tentative-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 9000,
    campaignId: 'campagne-1',
    paymentIntentId: 'pi_1',
    lignes: [{ productId: '101', contenance: '50ml', quantite: 1 }],
  };
  const commun = {
    reservation,
    campagne,
    uid: reservation.uid,
    commandeId: reservation.commandeId,
    attemptId: reservation.attemptId,
    paymentIntentId: reservation.paymentIntentId,
    currency: 'eur',
  };
  assert.equal(
    deciderConsommationFlash({ ...commun, montantRecu: 9000 }).action,
    'refuser'
  );
  assert.equal(
    deciderLiberationFlash({ ...commun, montantIntent: 9000 }).action,
    'refuser'
  );
  const verifie = {
    identiteVerifiee: true,
    campaignIdAttendu: 'campagne-1',
    documentCampaignId: 'campagne-1',
  };
  assert.equal(
    deciderConsommationFlash({ ...commun, ...verifie, paymentIntentId: '', montantRecu: 9000 }).action,
    'refuser'
  );
  assert.equal(
    deciderConsommationFlash({
      ...commun,
      ...verifie,
      campaignIdAttendu: 'autre-campagne',
      montantRecu: 9000,
    }).action,
    'refuser'
  );
  assert.equal(
    deciderLiberationFlash({
      ...commun,
      ...verifie,
      documentCampaignId: 'document-autre',
      montantIntent: 9000,
    }).action,
    'refuser'
  );
  const consommation = deciderConsommationFlash({ ...commun, ...verifie, montantRecu: 9000 });
  const liberation = deciderLiberationFlash({ ...commun, ...verifie, montantIntent: 9000 });
  assert.equal(consommation.action, 'consommer');
  assert.equal(consommation.produitsDetail[0].quantiteReservee, 0);
  assert.equal(consommation.produitsDetail[0].quantiteConsommee, 1);
  assert.equal(liberation.action, 'liberer');
  assert.equal(liberation.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 0);

  const sansPaiement = {
    ...reservation,
    paymentIntentId: null,
  };
  const liberationAbsente = deciderLiberationFlash({
    ...commun,
    reservation: sansPaiement,
    paymentIntentId: '',
    montantIntent: 9000,
    absencePaymentIntentProuvee: true,
    campaignIdAttendu: 'campagne-1',
    documentCampaignId: 'campagne-1',
  });
  assert.equal(liberationAbsente.action, 'liberer');
  assert.equal(
    deciderLiberationFlash({
      ...commun,
      paymentIntentId: '',
      montantIntent: 9000,
      absencePaymentIntentProuvee: true,
      campaignIdAttendu: 'campagne-1',
      documentCampaignId: 'campagne-1',
    }).action,
    'refuser'
  );
});

test('une combinaison encore occupée bloque sans fermeture partielle', async () => {
  const instant = 1_700_000_000_000;
  const cas = [
    {
      nom: 'payable',
      endTimestamp: instant + 60_000,
      code: 'COMBINAISON_DEJA_ACTIVE',
    },
    {
      nom: 'absente',
      endTimestamp: undefined,
      code: 'COMBINAISON_DEJA_ACTIVE',
    },
    {
      nom: 'nulle',
      endTimestamp: null,
      code: 'COMBINAISON_DEJA_ACTIVE',
    },
    {
      nom: 'texte',
      endTimestamp: '1700000000000',
      code: 'COMBINAISON_DEJA_ACTIVE',
    },
    {
      nom: 'infinie',
      endTimestamp: Number.POSITIVE_INFINITY,
      code: 'COMBINAISON_DEJA_ACTIVE',
    },
  ];

  for (const item of cas) {
    const base = baseProtegee();
    const produits = [ligneQuota(2, 1)];
    const champs = {
      endTimestamp: item.endTimestamp,
      produitsDetail: produits,
    };
    if (item.nom === 'absente') {
      delete champs.endTimestamp;
    }
    poserActive(base, `ancienne-${item.nom}`, champs);
    poserActive(base, 'expiree-voisine', {
      endTimestamp: instant - 1,
      produitsDetail: [ligneQuota(3, 1)],
    });
    const brouillon = await creerCampagneBrouillon(demande(base, {
      genererIdentifiant: identifiants(`brouillon-${item.nom}`, `flash-${item.nom}`, `ligne-${item.nom}`),
    }));
    const avantAncienne = base.lireChemin(`flash_sale_campaigns/ancienne-${item.nom}`);
    const avantVoisine = base.lireChemin('flash_sale_campaigns/expiree-voisine');
    const avantProjection = base.lireChemin('flash_sales/active_sale');

    const error = await rejet(publier(base, brouillon.campaignId, instant));

    assert.equal(error.code, item.code, item.nom);
    assert.equal(error.status, 409);
    assert.deepEqual(base.lireChemin(`flash_sale_campaigns/ancienne-${item.nom}`), avantAncienne);
    assert.deepEqual(base.lireChemin('flash_sale_campaigns/expiree-voisine'), avantVoisine);
    assert.equal(base.lireChemin(`flash_sale_campaigns/${brouillon.campaignId}`).status, 'draft');
    assert.deepEqual(base.lireChemin('flash_sales/active_sale'), avantProjection);
    assert.equal(
      base.historique.at(-1).every((operation) => operation.type === 'read'),
      true,
      item.nom
    );
    verifierStockIntact(base);
  }

  const incoherent = baseProtegee();
  poserActive(incoherent, 'future-vide', {
    endTimestamp: instant + 60_000,
    produitsDetail: [],
  });
  const brouillonIncoherent = await creerCampagneBrouillon(demande(incoherent, {
    genererIdentifiant: identifiants('brouillon-incoherent', 'flash-incoherent', 'ligne-incoherent'),
  }));
  const avantIncoherente = incoherent.lireChemin('flash_sale_campaigns/future-vide');
  const publiee = await publier(
    incoherent,
    brouillonIncoherent.campaignId,
    instant
  );
  assert.equal(publiee.campagne.status, 'active');
  assert.equal(
    incoherent.lireChemin('flash_sale_campaigns/brouillon-incoherent').status,
    'active'
  );
  assert.deepEqual(incoherent.lireChemin('flash_sale_campaigns/future-vide'), avantIncoherente);
  verifierZoneIntouchable(incoherent);
});

test('une réservation concurrente et une écriture interrompue ne perdent aucun quota', async () => {
  const instant = 1_700_000_000_000;
  const base = baseProtegee();
  poserActive(base, 'expiree', {
    endTimestamp: instant - 1,
    produitsDetail: [ligneQuota(2, 1)],
  });
  const brouillon = await creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('campagne-course', 'flash-course', 'ligne-course'),
  }));
  const refExpiree = base.db.collection('flash_sale_campaigns').doc('expiree');

  const course = await Promise.all([
    publier(base, brouillon.campaignId, instant),
    base.db.runTransaction(async (transaction) => {
      const snap = await transaction.get(refExpiree);
      const produitsDetail = snap.data().produitsDetail.map((ligne) => ({ ...ligne }));
      produitsDetail[0] = {
        ...produitsDetail[0],
        quantiteReservee: produitsDetail[0].quantiteReservee + 1,
      };
      transaction.update(refExpiree, { produitsDetail });
    }),
  ]);

  const expiree = base.lireChemin('flash_sale_campaigns/expiree');
  assert.equal(course[0].campagne.status, 'active');
  assert.equal(expiree.status, 'active');
  assert.equal(expiree.published, true);
  assert.equal(expiree.endTimestamp, instant - 1);
  assert.equal(expiree.produitsDetail[0].quotaInitial, 5);
  assert.equal(expiree.produitsDetail[0].quantiteReservee, 3);
  assert.equal(expiree.produitsDetail[0].quantiteConsommee, 1);
  assert.ok(base.lireConflits() >= 1);
  verifierStockIntact(base);

  const interrompue = baseProtegee();
  const produits = [ligneQuota(2, 1)];
  poserActive(interrompue, 'expiree', {
    endTimestamp: instant - 1,
    produitsDetail: produits,
  });
  const brouillonInterrompu = await creerCampagneBrouillon(demande(interrompue, {
    genererIdentifiant: identifiants('campagne-stop', 'flash-stop', 'ligne-stop'),
  }));
  const avantExpiree = interrompue.lireChemin('flash_sale_campaigns/expiree');
  const avantBrouillon = interrompue.lireChemin(`flash_sale_campaigns/${brouillonInterrompu.campaignId}`);
  const avantProjection = interrompue.lireChemin('flash_sales/active_sale');
  interrompue.interrompreProchaineEcriture('create');

  const erreur = await rejet(publier(interrompue, brouillonInterrompu.campaignId, instant));

  assert.equal(erreur.code, 'ECRITURE_INTERROMPUE');
  assert.equal(
    interrompue.lireChemin(`flash_sales/${brouillonInterrompu.campaignId}`),
    undefined
  );
  assert.deepEqual(interrompue.lireChemin('flash_sale_campaigns/expiree'), avantExpiree);
  assert.deepEqual(
    interrompue.lireChemin(`flash_sale_campaigns/${brouillonInterrompu.campaignId}`),
    avantBrouillon
  );
  assert.deepEqual(interrompue.lireChemin('flash_sales/active_sale'), avantProjection);
  verifierStockIntact(interrompue);
});

test('des campagnes différentes coexistent sans modifier la première ni active_sale', async () => {
  const instant = 1_700_000_000_000;
  const base = baseProtegee();
  const prix100 = prixParContenance['DUBAI OUD ROYAL']['100ml'];
  const premiere = await creerCampagneBrouillon(demande(base, {
    genererIdentifiant: identifiants('campagne-a', 'flash-a', 'ligne-a'),
  }));
  const publiee = await publier(base, premiere.campaignId, instant);
  const avant = base.lireChemin('flash_sale_campaigns/campagne-a');

  const autreProduit = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [ligneValide({
      productId: '102',
      contenance: '100ml',
      prixFlash: 100,
    })],
    genererIdentifiant: identifiants('campagne-b', 'flash-b', 'ligne-b'),
  }));
  const autreContenance = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [ligneValide({
      contenance: '100ml',
      prixFlash: Math.min(90, prix100 - 1),
    })],
    genererIdentifiant: identifiants('campagne-c', 'flash-c', 'ligne-c'),
  }));

  const produitDifferent = await publier(base, autreProduit.campaignId, instant);
  const contenanceDifferente = await publier(base, autreContenance.campaignId, instant);
  assert.equal(produitDifferent.campagne.status, 'active');
  assert.equal(contenanceDifferente.campagne.status, 'active');
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-a'), avant);
  assert.equal(avant.endTimestamp, publiee.campagne.endTimestamp);
  assert.equal(base.lireChemin('flash_sales/campagne-b').produitsDetail[0].productId, '102');
  assert.equal(base.lireChemin('flash_sales/campagne-c').produitsDetail[0].contenance, '100ml');
  for (const id of ['campagne-b', 'campagne-c']) {
    const ligne = base.lireChemin(`flash_sales/${id}`).produitsDetail[0];
    assert.equal(ligne.quotaInitial, undefined);
    assert.equal(ligne.quantiteReservee, undefined);
    assert.equal(ligne.quantiteConsommee, undefined);
  }
  verifierZoneIntouchable(base);

  const courseBase = baseProtegee();
  const gauche = await creerCampagneBrouillon(demande(courseBase, {
    genererIdentifiant: identifiants('course-1', 'flash-course-1', 'ligne-course-1'),
  }));
  const droite = await creerCampagneBrouillon(demande(courseBase, {
    produitsDetail: [ligneValide({
      contenance: '100ml',
      prixFlash: Math.min(90, prix100 - 1),
    })],
    genererIdentifiant: identifiants('course-2', 'flash-course-2', 'ligne-course-2'),
  }));
  const course = await Promise.all([
    publier(courseBase, gauche.campaignId, instant),
    publier(courseBase, droite.campaignId, instant),
  ]);
  assert.equal(course[0].campagne.status, 'active');
  assert.equal(course[1].campagne.status, 'active');
  assert.equal(courseBase.lireChemin('flash_sales/course-1').campaignId, 'course-1');
  assert.equal(courseBase.lireChemin('flash_sales/course-2').campaignId, 'course-2');
  verifierZoneIntouchable(courseBase);

  const reserve = baseProtegee();
  reserve.poser('flash_sale_campaigns/active_sale', {
    campaignId: 'active_sale',
    status: 'draft',
    published: false,
    dureeHeures: 24,
    produitsDetail: [ligneQuota(0, 0)],
  });
  const identifiant = await rejet(publier(reserve, 'active_sale', instant));
  assert.equal(identifiant.code, 'IDENTIFIANT_RESERVE');
  assert.equal(reserve.lireChemin('flash_sale_campaigns/active_sale').status, 'draft');
  verifierZoneIntouchable(reserve);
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
    "app.post('/admin/flash-campaigns/:campaignId/publish', requireAdmin",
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

  const suppression = bloc.slice(bloc.indexOf("app.delete('/admin/flash-sale'"));
  assert.equal(suppression.includes('retirerProjectionFlash'), true);
  assert.equal(suppression.includes('active_sale'), false);
  assert.equal(suppression.includes('publierCampagneBrouillon'), false);

  const moduleSource = fs.readFileSync(path.join(dossier, 'flashCampaigns.js'), 'utf8');
  const publicationModule = moduleSource.slice(
    moduleSource.indexOf('async function publierCampagneBrouillon'),
    moduleSource.indexOf('async function listerCampagnes')
  );
  assert.equal(publicationModule.includes('active_sale'), true);
  assert.equal(publicationModule.includes('construireProjectionActiveSale'), true);
  assert.equal(publicationModule.includes('runTransaction'), true);
  assert.equal(publicationModule.includes('collection(\'produits\')'), false);
  assert.equal(publicationModule.includes('stock_global'), false);
  assert.equal(publicationModule.includes('stripe'), false);
  assert.equal(publicationModule.includes('flash_sale_reservations'), false);
  assert.equal(moduleSource.includes('prod.prix'), false);
  assert.equal(moduleSource.includes('prixParContenance.cjs'), true);

  const reservation = moduleSource.slice(
    moduleSource.indexOf('function preparerReservationFlash'),
    moduleSource.indexOf('function deciderConsommationFlash')
  );
  assert.equal(reservation.includes('active_sale'), false);
  assert.equal(reservation.includes('construireProjectionActiveSale'), false);

  const paiement = source.slice(
    source.indexOf('function creationStripeDefinitivementAbsente'),
    source.indexOf('// ⚡ GESTION DES VENTES FLASH (ADMIN)')
  );
  assert.equal(paiement.includes('function creationStripeDefinitivementAbsente'), true);
  assert.equal(paiement.includes('stripe_webhook_events'), true);
  assert.equal(paiement.includes('payment_intent.succeeded'), true);
  assert.equal(paiement.includes('payment_intent.canceled'), true);
  assert.equal(paiement.includes('publierCampagneBrouillon'), false);
  assert.equal(paiement.includes('retirerProjectionFlash'), false);
});
