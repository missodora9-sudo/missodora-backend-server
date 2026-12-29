import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  calculerQuantiteDisponible,
  campagneExpiree,
  campagneEpuisee,
  campagneVendable,
  classerCampagne,
  reouvertureValable,
  deciderClotureOuReouverture,
  reponsePublicationFlashDesactivee,
  construireProjectionActiveSale,
  preparerEtatProjection,
  creerCampagneBrouillon,
  archiverCampagne,
  publierCampagneBrouillon,
  retirerProjectionFlash,
  deciderConsommationFlash,
  deciderLiberationFlash,
  listerCampagnes,
  lireCampagne,
  retirerCampagneHistorique,
  reconcilierCampagnesExpirees,
  reponseReconciliationExpiree,
  reconcilierProjectionsPubliques,
  reponseReconciliationProjections,
  normaliserGroupesReservation,
  empreinteGroupes,
  reservationCompatibleAvecGroupes,
  reservationCompatibleAvecPaiement,
  preparerReservationFlash,
  articleRevendiqueFlash,
  centimesPrixFlash,
  verifierCampagnePayable,
  trouverLigneCampagne,
} = require('./flashCampaigns.js');
const { creerServiceTransactionsPaiement } = require('./services/stripePaymentTransactions.js');
const { prixParContenance } = require('./data/prixParContenance.cjs');

const dossier = path.dirname(fileURLToPath(import.meta.url));
const cheminAdminFlash = path.join(dossier, 'routes', 'adminFlashCampaigns.js');
const ADMIN = 'admin-test';
const fieldValueTest = {
  delete() {
    return { __suppressionChamp: true };
  },
};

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
    const ref = { path: `${collection}/${id}`, id, collection };
    ref.get = async () => {
      const valeur = docs.get(ref.path);
      return {
        exists: valeur !== undefined,
        id,
        data() {
          return valeur === undefined ? undefined : cloner(valeur);
        },
      };
    };
    return ref;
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
              const suivant = { ...docs.get(item.path) };
              for (const [cle, valeur] of Object.entries(item.data)) {
                if (valeur && typeof valeur === 'object' && valeur.__suppressionChamp === true) {
                  delete suivant[cle];
                } else {
                  suivant[cle] = valeur;
                }
              }
              docs.set(item.path, suivant);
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
    ['contenance', 'flashId', 'prixFlash', 'productId', 'quantiteDisponible']
  );
  assert.equal(resultat.projection.produitsDetail[0].quantiteDisponible, campagne.produitsDetail[0].quotaInitial);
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

function ligneDisponible(quotaInitial, quantiteReservee, quantiteConsommee, productId = '101') {
  return {
    productId,
    contenance: '50ml',
    quotaInitial,
    quantiteReservee,
    quantiteConsommee,
  };
}

function campagneSuivi(champs = {}) {
  return {
    campaignId: 'campagne-suivi',
    status: 'active',
    published: true,
    endTimestamp: 1_700_000_000_000 + 60_000,
    produitsDetail: [ligneDisponible(5, 1, 0)],
    ...champs,
  };
}

test('une campagne dont la date est dépassée est expirée, même si le quota reste', () => {
  const instant = 1_700_000_000_000;
  const expiree = campagneSuivi({
    endTimestamp: instant,
    produitsDetail: [ligneDisponible(5, 1, 0)],
  });
  const encoreOuverte = campagneSuivi({
    endTimestamp: instant + 1,
    produitsDetail: [ligneDisponible(5, 1, 0)],
  });
  const expireeEtEpuisee = campagneSuivi({
    endTimestamp: instant - 1,
    produitsDetail: [ligneDisponible(2, 1, 1)],
  });

  assert.equal(calculerQuantiteDisponible(expiree.produitsDetail[0]), 4);
  assert.equal(campagneExpiree(expiree, instant), true);
  assert.equal(campagneEpuisee(expiree), false);
  assert.equal(campagneVendable(expiree, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(expiree, instant), {
    action: 'cloturer',
    reason: 'expired',
  });
  assert.equal(campagneExpiree(encoreOuverte, instant), false);
  assert.equal(campagneVendable(encoreOuverte, instant), true);
  assert.equal(campagneExpiree(expireeEtEpuisee, instant), true);
  assert.equal(campagneEpuisee(expireeEtEpuisee), true);
  assert.deepEqual(deciderClotureOuReouverture(expireeEtEpuisee, instant), {
    action: 'cloturer',
    reason: 'expired',
  });
});

test('une campagne dont toutes les lignes ont un disponible nul est épuisée', () => {
  const instant = 1_700_000_000_000;
  const epuisee = campagneSuivi({
    endTimestamp: instant + 3_600_000,
    produitsDetail: [
      ligneDisponible(4, 3, 1, '101'),
      ligneDisponible(2, 0, 2, '102'),
    ],
  });

  assert.equal(calculerQuantiteDisponible(epuisee.produitsDetail[0]), 0);
  assert.equal(calculerQuantiteDisponible(epuisee.produitsDetail[1]), 0);
  assert.equal(campagneExpiree(epuisee, instant), false);
  assert.equal(campagneEpuisee(epuisee), true);
  assert.equal(campagneVendable(epuisee, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(epuisee, instant), {
    action: 'cloturer',
    reason: 'quota',
  });

  const dejaClose = {
    ...epuisee,
    saleClosedAt: instant,
    saleCloseReason: 'quota',
  };
  assert.deepEqual(deciderClotureOuReouverture(dejaClose, instant), {
    action: 'aucune',
    reason: null,
  });
});

test('une ligne à zéro et une ligne encore disponible laissent la campagne vendable', () => {
  const instant = 1_700_000_000_000;
  const campagne = campagneSuivi({
    endTimestamp: instant + 3_600_000,
    produitsDetail: [
      ligneDisponible(3, 2, 1, '101'),
      ligneDisponible(4, 1, 1, '102'),
    ],
  });

  assert.equal(calculerQuantiteDisponible(campagne.produitsDetail[0]), 0);
  assert.equal(calculerQuantiteDisponible(campagne.produitsDetail[1]), 2);
  assert.equal(campagneEpuisee(campagne), false);
  assert.equal(campagneExpiree(campagne, instant), false);
  assert.equal(campagneVendable(campagne, instant), true);
  assert.deepEqual(deciderClotureOuReouverture(campagne, instant), {
    action: 'aucune',
    reason: null,
  });
});

test('une campagne épuisée pour quota peut être rouverte après libération tant que la date est future', () => {
  const instant = 1_700_000_000_000;
  const fin = instant + 3_600_000;
  const closee = campagneSuivi({
    endTimestamp: fin,
    saleClosedAt: instant - 5_000,
    saleCloseReason: 'quota',
    produitsDetail: [ligneDisponible(3, 2, 1)],
  });
  const apresLiberation = {
    ...closee,
    produitsDetail: [ligneDisponible(3, 1, 1)],
  };
  const reouvertureEgale = {
    ...apresLiberation,
    saleReopenedAt: apresLiberation.saleClosedAt,
  };
  const reouvertureAnterieure = {
    ...apresLiberation,
    saleReopenedAt: apresLiberation.saleClosedAt - 1,
  };
  const rouverte = {
    ...apresLiberation,
    saleReopenedAt: new Date(apresLiberation.saleClosedAt + 1),
  };

  assert.equal(campagneEpuisee(closee), true);
  assert.equal(reouvertureValable(closee, instant), false);
  assert.equal(calculerQuantiteDisponible(apresLiberation.produitsDetail[0]), 1);
  assert.equal(campagneExpiree(apresLiberation, instant), false);
  assert.equal(campagneVendable(apresLiberation, instant), false);
  assert.equal(reouvertureValable(apresLiberation, instant), true);
  assert.deepEqual(deciderClotureOuReouverture(apresLiberation, instant), {
    action: 'rouvrir',
    reason: 'quota',
  });
  assert.equal(reouvertureValable(reouvertureEgale, instant), true);
  assert.equal(campagneVendable(reouvertureEgale, instant), false);
  assert.equal(reouvertureValable(reouvertureAnterieure, instant), true);
  assert.equal(campagneVendable(reouvertureAnterieure, instant), false);
  assert.equal(reouvertureValable(rouverte, instant), false);
  assert.equal(campagneVendable(rouverte, instant), true);
  assert.equal(campagneEpuisee(rouverte), false);
  assert.deepEqual(deciderClotureOuReouverture(rouverte, instant), {
    action: 'aucune',
    reason: null,
  });
});

test('une campagne expirée ne peut pas être rouverte, même après une libération', () => {
  const instant = 1_700_000_000_000;
  const apresLiberation = campagneSuivi({
    endTimestamp: instant - 1,
    saleClosedAt: instant - 10_000,
    saleCloseReason: 'quota',
    produitsDetail: [ligneDisponible(3, 0, 1)],
  });
  const dejaExpiree = {
    ...apresLiberation,
    saleCloseReason: 'expired',
  };
  const reouvertureTentee = {
    ...dejaExpiree,
    saleReopenedAt: dejaExpiree.saleClosedAt + 1,
  };

  assert.equal(calculerQuantiteDisponible(apresLiberation.produitsDetail[0]), 2);
  assert.equal(campagneExpiree(apresLiberation, instant), true);
  assert.equal(campagneVendable(apresLiberation, instant), false);
  assert.equal(reouvertureValable(apresLiberation, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(apresLiberation, instant), {
    action: 'cloturer',
    reason: 'expired',
  });
  assert.equal(reouvertureValable(dejaExpiree, instant), false);
  assert.equal(campagneVendable(dejaExpiree, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(dejaExpiree, instant), {
    action: 'aucune',
    reason: null,
  });
  assert.equal(reouvertureValable(reouvertureTentee, instant), false);
  assert.equal(campagneVendable(reouvertureTentee, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(reouvertureTentee, instant), {
    action: 'cloturer',
    reason: 'expired',
  });
});

test('une campagne brouillon ou fermée sans publication n\'est pas clôturée automatiquement', () => {
  const instant = 1_700_000_000_000;
  const brouillon = campagneSuivi({
    status: 'draft',
    published: false,
    endTimestamp: instant - 1,
    produitsDetail: [ligneDisponible(2, 2, 0)],
  });
  const brouillonPublieParErreur = {
    ...brouillon,
    published: true,
  };
  const fermee = campagneSuivi({
    status: 'closed',
    published: false,
    endTimestamp: null,
    produitsDetail: [ligneDisponible(2, 0, 0)],
  });

  assert.equal(campagneExpiree(brouillon, instant), true);
  assert.equal(campagneEpuisee(brouillon), true);
  assert.equal(campagneVendable(brouillon, instant), false);
  assert.equal(reouvertureValable(brouillon, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(brouillon, instant), {
    action: 'aucune',
    reason: null,
  });
  assert.deepEqual(deciderClotureOuReouverture(brouillonPublieParErreur, instant), {
    action: 'aucune',
    reason: null,
  });
  assert.equal(campagneVendable(fermee, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(fermee, instant), {
    action: 'aucune',
    reason: null,
  });
});

test('une campagne sans lignes ou incohérente n\'est pas vendable par défaut', () => {
  const instant = 1_700_000_000_000;
  const base = campagneSuivi({ endTimestamp: instant + 3_600_000 });
  const sansLignes = { ...base, produitsDetail: [] };
  const lignesAbsentes = { ...base, produitsDetail: null };
  const compteurNegatif = {
    ...base,
    produitsDetail: [ligneDisponible(5, -1, 0)],
  };
  const compteurManquant = {
    ...base,
    produitsDetail: [{ productId: '101', contenance: '50ml', quotaInitial: 5, quantiteReservee: 0 }],
  };
  const depassement = {
    ...base,
    produitsDetail: [ligneDisponible(5, 4, 2)],
  };
  const clotureIllisible = {
    ...base,
    saleClosedAt: 'hier',
    saleCloseReason: 'quota',
  };

  assert.equal(campagneEpuisee(sansLignes), false);
  assert.equal(campagneVendable(sansLignes, instant), false);
  assert.equal(campagneVendable(lignesAbsentes, instant), false);
  assert.equal(campagneEpuisee(compteurNegatif), false);
  assert.equal(campagneVendable(compteurNegatif, instant), false);
  assert.equal(campagneEpuisee(compteurManquant), false);
  assert.equal(campagneVendable(compteurManquant, instant), false);
  assert.equal(campagneEpuisee(depassement), false);
  assert.equal(campagneVendable(depassement, instant), false);
  assert.equal(campagneVendable(clotureIllisible, instant), false);
  assert.equal(campagneVendable(null, instant), false);
  assert.equal(campagneVendable(base, undefined), false);
  assert.equal(campagneVendable(base, -1), false);
  assert.deepEqual(deciderClotureOuReouverture(sansLignes, instant), {
    action: 'aucune',
    reason: null,
  });
  assert.deepEqual(deciderClotureOuReouverture(depassement, instant), {
    action: 'aucune',
    reason: null,
  });
  assert.deepEqual(deciderClotureOuReouverture(base, undefined), {
    action: 'aucune',
    reason: null,
  });
});

function horodatageToDate(ms) {
  return {
    toDate() {
      return new Date(ms);
    },
  };
}

function horodatageSecondes(ms) {
  return {
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1_000_000,
  };
}

test('une relecture Firestore des clôtures compare les Timestamp sans rouvrir une campagne expirée', () => {
  const instant = 1_700_000_000_000;
  const fin = instant + 3_600_000;
  const apresLiberation = campagneSuivi({
    endTimestamp: fin,
    saleClosedAt: horodatageSecondes(instant - 5_000),
    saleCloseReason: 'quota',
    produitsDetail: [ligneDisponible(3, 1, 1)],
  });
  const memeInstant = {
    ...apresLiberation,
    saleReopenedAt: horodatageToDate(instant - 5_000),
  };
  const nanosInsuffisants = {
    ...apresLiberation,
    saleReopenedAt: {
      seconds: Math.floor((instant - 5_000) / 1000),
      nanoseconds: ((instant - 5_000) % 1000) * 1_000_000 + 999_999,
    },
  };
  const rouverte = {
    ...apresLiberation,
    saleReopenedAt: horodatageToDate(instant - 4_999),
  };
  const expireeRelue = campagneSuivi({
    endTimestamp: instant - 1,
    saleClosedAt: horodatageToDate(instant - 10_000),
    saleReopenedAt: horodatageSecondes(instant - 9_000),
    saleCloseReason: 'expired',
    produitsDetail: [ligneDisponible(3, 0, 1)],
  });
  const secondesNegatives = {
    ...apresLiberation,
    saleReopenedAt: { seconds: -1, nanoseconds: 0 },
  };
  const nanosecondesIncoherentes = {
    ...apresLiberation,
    saleReopenedAt: { seconds: 1_700_000_000, nanoseconds: 1_000_000_000 },
  };
  const toDateInvalide = {
    ...apresLiberation,
    saleReopenedAt: { toDate() { return new Date(Number.NaN); } },
  };
  const toDateNegative = {
    ...apresLiberation,
    saleReopenedAt: { toDate() { return new Date(-1); } },
  };
  const toDateLeve = {
    ...apresLiberation,
    saleReopenedAt: { toDate() { throw new Error('timestamp illisible'); } },
  };
  const finObjet = {
    ...apresLiberation,
    endTimestamp: horodatageSecondes(instant - 1),
  };

  assert.equal(calculerQuantiteDisponible(apresLiberation.produitsDetail[0]), 1);
  assert.equal(campagneExpiree(apresLiberation, instant), false);
  assert.equal(campagneVendable(apresLiberation, instant), false);
  assert.equal(reouvertureValable(apresLiberation, instant), true);
  assert.deepEqual(deciderClotureOuReouverture(apresLiberation, instant), {
    action: 'rouvrir',
    reason: 'quota',
  });
  assert.equal(campagneVendable(memeInstant, instant), false);
  assert.equal(reouvertureValable(memeInstant, instant), true);
  assert.equal(campagneVendable(nanosInsuffisants, instant), false);
  assert.equal(reouvertureValable(nanosInsuffisants, instant), true);
  assert.equal(campagneVendable(rouverte, instant), true);
  assert.equal(reouvertureValable(rouverte, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(rouverte, instant), {
    action: 'aucune',
    reason: null,
  });
  assert.equal(campagneExpiree(expireeRelue, instant), true);
  assert.equal(campagneVendable(expireeRelue, instant), false);
  assert.equal(reouvertureValable(expireeRelue, instant), false);
  assert.deepEqual(deciderClotureOuReouverture(expireeRelue, instant), {
    action: 'cloturer',
    reason: 'expired',
  });
  assert.equal(campagneVendable(secondesNegatives, instant), false);
  assert.equal(reouvertureValable(secondesNegatives, instant), true);
  assert.equal(campagneVendable(nanosecondesIncoherentes, instant), false);
  assert.equal(reouvertureValable(nanosecondesIncoherentes, instant), true);
  assert.equal(campagneVendable(toDateInvalide, instant), false);
  assert.equal(campagneVendable(toDateNegative, instant), false);
  assert.equal(campagneVendable(toDateLeve, instant), false);
  assert.equal(reouvertureValable(toDateLeve, instant), true);
  assert.equal(campagneExpiree(finObjet, instant), false);
  assert.equal(typeof finObjet.endTimestamp, 'object');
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
  assert.equal(bloc.includes('creerRouteurAdminFlashCampaigns'), true);
  assert.equal(bloc.includes('requireAdmin'), true);
  assert.equal(bloc.includes('logAdminAction'), true);
  assert.equal(bloc.includes("require(\"./flashCampaigns\")"), false);

  const moduleAdmin = fs.readFileSync(cheminAdminFlash, 'utf8');

  const routesAdmin = [
    'router.get("/admin/flash-sale", requireAdmin',
    'router.post("/admin/flash-sale", requireAdmin',
    'router.post("/admin/flash-campaigns", requireAdmin',
    'router.get("/admin/flash-campaigns", requireAdmin',
    'router.post("/admin/flash-campaigns/reconcile-expired", requireAdmin',
    'router.get("/admin/flash-campaigns/:campaignId", requireAdmin',
    'router.post("/admin/flash-campaigns/:campaignId/publish", requireAdmin',
    'router.post("/admin/flash-campaigns/:campaignId/archive-historique", requireAdmin',
    'router.post("/admin/flash-campaigns/:campaignId/close", requireAdmin',
    'router.post("/admin/flash-campaigns/reconcile-projections", requireAdmin',
    'router.delete("/admin/flash-sale", requireAdmin',
  ];

  for (const route of routesAdmin) {
    assert.equal(moduleAdmin.includes(route), true, route);
  }

  const publication = moduleAdmin.slice(
    moduleAdmin.indexOf('router.post("/admin/flash-sale"'),
    moduleAdmin.indexOf('router.post("/admin/flash-campaigns"')
  );
  assert.equal(publication.includes('reponsePublicationFlashDesactivee'), true);
  assert.equal(publication.includes('active_sale'), false);
  assert.equal(publication.includes('.collection('), false);
  assert.equal(publication.includes('runTransaction'), false);
  assert.equal(publication.includes('db'), false);

  const nouvellesRoutes = moduleAdmin.slice(
    moduleAdmin.indexOf('router.post("/admin/flash-campaigns"'),
    moduleAdmin.indexOf('router.delete("/admin/flash-sale"')
  );
  assert.equal(nouvellesRoutes.includes('active_sale'), false);
  assert.equal(nouvellesRoutes.includes('flash_sales'), false);

  const suppression = moduleAdmin.slice(moduleAdmin.indexOf('router.delete("/admin/flash-sale"'));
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

  const sourceStripe = fs.readFileSync(path.join(dossier, 'services/stripeService.js'), 'utf8');
  assert.equal(sourceStripe.includes('function creationStripeDefinitivementAbsente'), true);
  assert.equal(sourceStripe.includes('publierCampagneBrouillon'), false);
  assert.equal(sourceStripe.includes('retirerProjectionFlash'), false);

  const sourceTransactions = fs.readFileSync(path.join(dossier, 'services/stripePaymentTransactions.js'), 'utf8');
  const paiementModule = sourceTransactions.slice(
    sourceTransactions.indexOf('function verifierObjetPaymentIntent'),
    sourceTransactions.indexOf('module.exports')
  );
  const paiementServeur = source.slice(
    source.indexOf('/webhook/stripe'),
    source.indexOf('// ⚡ GESTION DES VENTES FLASH (ADMIN)')
  );
  const paiement = paiementModule + paiementServeur;
  assert.equal(paiement.includes('stripe_webhook_events'), true);
  assert.equal(paiement.includes('payment_intent.succeeded'), true);
  assert.equal(paiement.includes('payment_intent.canceled'), true);
  assert.equal(paiement.includes('publierCampagneBrouillon'), false);
  assert.equal(paiement.includes('retirerProjectionFlash'), false);
  assert.equal(source.includes('function verifierObjetPaymentIntent'), false);
  assert.equal(source.includes('creerServiceTransactionsPaiement'), true);
  assert.equal(source.includes('const transactionsPaiement = creerServiceTransactionsPaiement'), true);
  assert.equal(source.includes('transactionsPaiement.forcerConflitTransaction(scenarioLecture)'), true);
  assert.equal(source.includes('transactionsPaiement.verifierPaymentIntentEvenement'), true);
  assert.equal(source.includes('transactionsPaiement.transactionPaymentIntentSucceeded'), true);
  assert.equal(source.includes('transactionsPaiement.transactionPaymentIntentCanceled'), true);
});

function ligneReservation(productId, contenance, quantite, prixFlashCents) {
  return { productId, contenance, quantite, prixFlashCents };
}

function refusReservation(fn) {
  assert.throws(fn, (error) => {
    refusReservation.erreur = error;
    return true;
  });
  return refusReservation.erreur;
}

test('une réservation ancienne ou à groupes se normalise sans base', () => {
  const cinquante = ligneReservation('101', '50ml', 2, 9900);
  const cent = ligneReservation('101', '100ml', 1, 10900);
  const trente = ligneReservation('102', '30ml', 1, 7900);
  const ancienAttendu = [{
    campaignId: 'campagne-a',
    lignes: [cinquante],
  }];

  assert.deepEqual(normaliserGroupesReservation({
    campaignId: ' campagne-a ',
    lignes: [{ ...cinquante, quotaInitial: 5 }],
  }), ancienAttendu);

  assert.deepEqual(normaliserGroupesReservation({
    groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
  }), ancienAttendu);

  assert.deepEqual(normaliserGroupesReservation({
    groupes: [
      { campaignId: 'campagne-b', lignes: [trente] },
      { campaignId: 'campagne-a', lignes: [cinquante, cent] },
    ],
  }), [
    { campaignId: 'campagne-b', lignes: [trente] },
    { campaignId: 'campagne-a', lignes: [cinquante, cent] },
  ]);

  const groupes = [
    { campaignId: 'campagne-b', lignes: [trente] },
    { campaignId: 'campagne-a', lignes: [cent, cinquante] },
  ];
  const groupesInverses = [
    { campaignId: 'campagne-a', lignes: [cinquante, cent] },
    { campaignId: 'campagne-b', lignes: [trente] },
  ];
  assert.equal(empreinteGroupes(groupes), empreinteGroupes(groupesInverses));

  const identite = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    montantCents: 18899,
    paymentIntentId: 'pi_1',
    status: 'reserved',
  };
  assert.equal(reservationCompatibleAvecGroupes({
    ...identite,
    campaignId: 'campagne-a',
    lignes: [cinquante],
  }, {
    ...identite,
    groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
  }), true);
  assert.equal(reservationCompatibleAvecGroupes({
    ...identite,
    groupes,
  }, {
    ...identite,
    groupes: groupesInverses,
  }), true);

  assert.deepEqual(normaliserGroupesReservation({
    campaignId: ' campagne-a ',
    lignes: [cent, cinquante],
    groupes: [{ campaignId: 'campagne-a', lignes: [cinquante, cent] }],
  }), [{ campaignId: 'campagne-a', lignes: [cinquante, cent] }]);
  assert.deepEqual(normaliserGroupesReservation({
    groupes: [{ campaignId: 'campagne-a', lignes: [cinquante, cent] }],
  })[0].campaignId, 'campagne-a');
});

test('une structure de réservation incohérente est refusée', () => {
  const cinquante = ligneReservation('101', '50ml', 1, 9900);
  const trente = ligneReservation('102', '30ml', 1, 7900);
  const cas = [
    {
      code: 'RESERVATION_GROUPE_DUPLIQUE',
      reservation: {
        groupes: [
          { campaignId: 'campagne-a', lignes: [cinquante] },
          { campaignId: ' campagne-a ', lignes: [trente] },
        ],
      },
    },
    {
      code: 'RESERVATION_LIGNE_DUPLIQUEE',
      reservation: {
        groupes: [{
          campaignId: 'campagne-a',
          lignes: [cinquante, ligneReservation('101', '50ml', 2, 9900)],
        }],
      },
    },
    {
      code: 'RESERVATION_FORMAT_INCOHERENT',
      reservation: {
        campaignId: 'campagne-a',
        groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
      },
    },
    {
      code: 'RESERVATION_FORMAT_INCOHERENT',
      reservation: {
        lignes: [cinquante],
        groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
      },
    },
    {
      code: 'RESERVATION_FORMAT_INCOHERENT',
      reservation: {
        campaignId: 'campagne-a',
        groupes: [
          { campaignId: 'campagne-a', lignes: [cinquante] },
          { campaignId: 'campagne-b', lignes: [trente] },
        ],
      },
    },
    {
      code: 'RESERVATION_FORMAT_INCOHERENT',
      reservation: {
        lignes: [cinquante],
        groupes: [
          { campaignId: 'campagne-a', lignes: [cinquante] },
          { campaignId: 'campagne-b', lignes: [trente] },
        ],
      },
    },
    {
      code: 'RESERVATION_FORMAT_INCOHERENT',
      reservation: {
        campaignId: 'campagne-b',
        lignes: [cinquante],
        groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
      },
    },
    {
      code: 'RESERVATION_FORMAT_INCOHERENT',
      reservation: {
        campaignId: 'campagne-a',
        lignes: [ligneReservation('101', '50ml', 2, 9800)],
        groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
      },
    },
  ];

  for (const item of cas) {
    const erreur = refusReservation(() => normaliserGroupesReservation(item.reservation));
    assert.equal(erreur.code, item.code);
    assert.equal(erreur.status, 409);
  }
});

test('la compatibilité des groupes exige la même commande et le même montant', () => {
  const cinquante = ligneReservation('101', '50ml', 2, 9900);
  const trente = ligneReservation('102', '30ml', 1, 7900);
  const identite = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    montantCents: 27700,
    paymentIntentId: 'pi_1',
    status: 'reserved',
  };
  const reservation = {
    ...identite,
    groupes: [
      { campaignId: 'campagne-a', lignes: [cinquante] },
      { campaignId: 'campagne-b', lignes: [trente] },
    ],
  };
  const attendu = {
    ...identite,
    groupes: reservation.groupes,
  };

  assert.equal(reservationCompatibleAvecGroupes(reservation, attendu), true);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    montantCents: 100,
  }), false);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    uid: 'autre-client',
  }), false);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    commandeId: 'cmd-2',
  }), false);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    attemptId: 'attempt-2',
  }), false);
  assert.equal(reservationCompatibleAvecGroupes({
    ...reservation,
    currency: 'usd',
  }, attendu), false);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    paymentIntentId: 'pi_2',
  }), false);
  assert.equal(reservationCompatibleAvecGroupes({
    ...reservation,
    status: 'consumed',
  }, attendu), false);
  assert.equal(reservationCompatibleAvecGroupes({
    ...reservation,
    status: 'released',
  }, attendu), false);
  const sansStatut = { ...reservation };
  delete sansStatut.status;
  assert.equal(reservationCompatibleAvecGroupes(sansStatut, attendu), false);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    groupes: [{
      campaignId: 'campagne-a',
      lignes: [ligneReservation('101', '50ml', 1, 9900)],
    }],
  }), false);
  assert.equal(reservationCompatibleAvecGroupes({
    ...identite,
    groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
  }, {
    ...identite,
    groupes: [{
      campaignId: 'campagne-a',
      lignes: [ligneReservation('101', '50ml', 2, 9800)],
    }],
  }), false);
  assert.equal(reservationCompatibleAvecGroupes(reservation, {
    ...attendu,
    groupes: [{ campaignId: 'campagne-a', lignes: [cinquante] }],
  }), false);

  const { paymentIntentId, ...reservationSansPaiement } = reservation;
  assert.equal(paymentIntentId, 'pi_1');
  assert.equal(reservationCompatibleAvecGroupes(reservationSansPaiement, attendu), true);
});

const INSTANT_RESERVATION = 1_700_000_000_000;

function ligneCompteur(productId, contenance, prixFlash, quotaInitial, quantiteReservee, quantiteConsommee) {
  return {
    productId,
    contenance,
    prixFlash,
    quotaInitial,
    quantiteReservee,
    quantiteConsommee,
  };
}

function campagnePayable(campaignId, ligne) {
  return {
    campaignId,
    status: 'active',
    published: true,
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [{ ...ligne }],
  };
}

function reservationAncienne(campaignId, ligne, statut = 'reserved') {
  return {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-ancien',
    campaignId,
    status: statut,
    paymentIntentId: 'pi_ancien',
    currency: 'eur',
    montantCents: 9900,
    lignes: [{
      productId: ligne.productId,
      contenance: ligne.contenance,
      quantite: 1,
      prixFlashCents: Math.round(ligne.prixFlash * 100),
    }],
  };
}

function demandeReservation(champs) {
  return {
    nouvelleReservationExiste: false,
    annulationConfirmee: false,
    paymentIntentAnnuleId: null,
    previousAttempt: null,
    uid: 'client-1',
    commandeId: 'cmd-1',
    maintenantMs: INSTANT_RESERVATION,
    ...champs,
  };
}

test('une ancienne réservation à un groupe est libérée avant une autre campagne', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 0, 0);
  const resultat = preparerReservationFlash(demandeReservation({
    flash: {
      groupes: [{
        campaignId: 'campagne-b',
        lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
      }],
    },
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneB),
    },
    ancienneReservation: reservationAncienne('campagne-a', ligneA),
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  }));

  assert.equal(resultat.ok, true);
  assert.equal(resultat.liberer, true);
  assert.equal(resultat.creer, true);
  assert.deepEqual(resultat.campagnes.map((campagne) => campagne.campaignId), ['campagne-a', 'campagne-b']);
  assert.equal(resultat.campagnes[0].produitsDetail[0].quantiteReservee, 0);
  assert.equal(resultat.campagnes[1].produitsDetail[0].quantiteReservee, 1);
  assert.equal(ligneA.quantiteReservee, 1);
  assert.equal(ligneB.quantiteReservee, 0);
});

test('libérer puis réserver la même campagne ne produit qu’une entrée', () => {
  const ligne = ligneCompteur('101', '50ml', 99, 5, 2, 1);
  const resultat = preparerReservationFlash(demandeReservation({
    flash: {
      groupes: [{
        campaignId: 'campagne-a',
        lignes: [{ productId: '101', contenance: '50ml', quantite: 1, prixFlashCents: 9900 }],
      }],
    },
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligne),
    },
    ancienneReservation: {
      ...reservationAncienne('campagne-a', ligne),
      lignes: [{ productId: '101', contenance: '50ml', quantite: 2, prixFlashCents: 9900 }],
    },
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  }));

  assert.equal(resultat.ok, true);
  assert.equal(resultat.campagnes.length, 1);
  assert.equal(resultat.campagnes[0].campaignId, 'campagne-a');
  assert.equal(resultat.campagnes[0].produitsDetail[0].quantiteReservee, 1);
  assert.equal(resultat.campagnes[0].produitsDetail[0].quantiteConsommee, 1);
  assert.equal(ligne.quantiteReservee, 2);
});

test('un quota insuffisant ou un prix modifié ne retourne aucun plan', () => {
  const ligne = ligneCompteur('101', '50ml', 99, 1, 0, 0);
  const quota = preparerReservationFlash(demandeReservation({
    flash: {
      campaignId: 'campagne-a',
      lignes: [{ productId: '101', contenance: '50ml', quantite: 2, prixFlashCents: 9900 }],
    },
    campagneNouvelle: campagnePayable('campagne-a', ligne),
  }));
  assert.equal(quota.ok, false);
  assert.equal(quota.error, 'QUOTA_INSUFFISANT');
  assert.equal(quota.campagnes, undefined);
  assert.equal(ligne.quantiteReservee, 0);

  const prix = preparerReservationFlash(demandeReservation({
    flash: {
      campaignId: 'campagne-a',
      lignes: [{ productId: '101', contenance: '50ml', quantite: 1, prixFlashCents: 9800 }],
    },
    campagneNouvelle: campagnePayable('campagne-a', ligne),
  }));
  assert.equal(prix.ok, false);
  assert.equal(prix.error, 'PRIX_FLASH_MODIFIE');
  assert.equal(prix.campagnes, undefined);
  assert.equal(ligne.quantiteReservee, 0);
});

test('deux groupes valides produisent deux entrées et un dépassement aucun plan', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 0, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 0, 0);
  const flash = {
    groupes: [
      {
        campaignId: 'campagne-a',
        lignes: [{ productId: '101', contenance: '50ml', quantite: 1, prixFlashCents: 9900 }],
      },
      {
        campaignId: 'campagne-b',
        lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
      },
    ],
  };
  const reussi = preparerReservationFlash(demandeReservation({
    flash,
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneB),
    },
  }));
  assert.equal(reussi.ok, true);
  assert.deepEqual(reussi.campagnes.map((campagne) => campagne.campaignId), ['campagne-a', 'campagne-b']);
  assert.equal(reussi.campagnes[0].produitsDetail[0].quantiteReservee, 1);
  assert.equal(reussi.campagnes[1].produitsDetail[0].quantiteReservee, 1);
  assert.equal(ligneA.quantiteReservee, 0);
  assert.equal(ligneB.quantiteReservee, 0);

  const ligneEtroite = ligneCompteur('102', '30ml', 79, 1, 1, 0);
  const partiel = preparerReservationFlash(demandeReservation({
    flash,
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneEtroite),
    },
  }));
  assert.equal(partiel.ok, false);
  assert.equal(partiel.error, 'CAMPAGNE_EPUISEE');
  assert.equal(partiel.campagnes, undefined);
  assert.equal(ligneA.quantiteReservee, 0);
  assert.equal(ligneEtroite.quantiteReservee, 1);
});

test('une réservation déjà consommée est refusée sans nouveau plan', () => {
  const ligne = ligneCompteur('101', '50ml', 99, 5, 0, 1);
  const historique = preparerReservationFlash(demandeReservation({
    flash: null,
    ancienneReservation: reservationAncienne('campagne-a', ligne, 'consumed'),
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  }));
  assert.equal(historique.ok, false);
  assert.equal(historique.error, 'RESERVATION_DEJA_CONSOMMEE');
  assert.equal(historique.campagnes, undefined);

  const groupes = preparerReservationFlash(demandeReservation({
    flash: {
      groupes: [{
        campaignId: 'campagne-b',
        lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
      }],
    },
    campagnesParId: {
      'campagne-b': campagnePayable('campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 0)),
    },
    ancienneReservation: reservationAncienne('campagne-a', ligne, 'consumed'),
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  }));
  assert.equal(groupes.ok, false);
  assert.equal(groupes.error, 'RESERVATION_DEJA_CONSOMMEE');
  assert.equal(groupes.campagnes, undefined);
});

test('le chemin historique sans groupes réserve et bascule une seule campagne', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 4, 0, 0);
  const reserve = preparerReservationFlash(demandeReservation({
    flash: {
      campaignId: 'campagne-b',
      lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
    },
    campagneNouvelle: campagnePayable('campagne-b', ligneB),
  }));
  assert.equal(reserve.ok, true);
  assert.equal(reserve.liberer, false);
  assert.equal(reserve.creer, true);
  assert.equal(reserve.campagnes.length, 1);
  assert.equal(reserve.campagnes[0].campaignId, 'campagne-b');
  assert.equal(reserve.campagnes[0].produitsDetail[0].quantiteReservee, 1);

  const bascule = preparerReservationFlash(demandeReservation({
    flash: {
      campaignId: 'campagne-b',
      lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
    },
    campagneNouvelle: campagnePayable('campagne-b', ligneB),
    campagneAncienne: campagnePayable('campagne-a', ligneA),
    ancienneReservation: reservationAncienne('campagne-a', ligneA),
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  }));
  assert.equal(bascule.ok, true);
  assert.equal(bascule.liberer, true);
  assert.deepEqual(bascule.campagnes.map((campagne) => campagne.campaignId), ['campagne-a', 'campagne-b']);
  assert.equal(bascule.campagnes[0].produitsDetail[0].quantiteReservee, 0);
  assert.equal(bascule.campagnes[1].produitsDetail[0].quantiteReservee, 1);
  assert.equal(ligneA.quantiteReservee, 1);
});

test('une liste de campagnes invalide est refusée en entier', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 1, 0);
  const flash = {
    groupes: [{
      campaignId: 'campagne-c',
      lignes: [{ productId: '103', contenance: '100ml', quantite: 1, prixFlashCents: 10900 }],
    }],
  };
  const ancienne = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-ancien',
    status: 'reserved',
    paymentIntentId: 'pi_ancien',
    groupes: [
      {
        campaignId: 'campagne-a',
        lignes: [{ productId: '101', contenance: '50ml', quantite: 1, prixFlashCents: 9900 }],
      },
      {
        campaignId: 'campagne-b',
        lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
      },
    ],
  };
  const campagnesParId = {
    'campagne-a': campagnePayable('campagne-a', ligneA),
    'campagne-b': campagnePayable('campagne-b', ligneB),
    'campagne-c': campagnePayable('campagne-c', ligneCompteur('103', '100ml', 109, 5, 0, 0)),
  };
  const acceptee = preparerReservationFlash(demandeReservation({
    flash,
    campagnesParId,
    ancienneReservation: ancienne,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignIds: [' campagne-b ', 'campagne-a'],
    },
  }));
  assert.equal(acceptee.ok, true);
  assert.equal(acceptee.campagnes[0].produitsDetail[0].quantiteReservee, 0);
  assert.equal(acceptee.campagnes[1].produitsDetail[0].quantiteReservee, 0);
  assert.equal(ligneA.quantiteReservee, 1);
  assert.equal(ligneB.quantiteReservee, 1);

  for (const flashCampaignIds of [
    ['campagne-a', ''],
    ['campagne-a', '   '],
    ['campagne-a', 12],
    [''],
  ]) {
    const ligne = ligneCompteur('101', '50ml', 99, 5, 1, 0);
    const refus = preparerReservationFlash(demandeReservation({
      flash,
      campagnesParId: {
        'campagne-a': campagnePayable('campagne-a', ligne),
        'campagne-c': campagnePayable('campagne-c', ligneCompteur('103', '100ml', 109, 5, 0, 0)),
      },
      ancienneReservation: reservationAncienne('campagne-a', ligne),
      annulationConfirmee: true,
      paymentIntentAnnuleId: 'pi_ancien',
      previousAttempt: {
        attemptId: 'attempt-ancien',
        flashCampaignId: 'campagne-a',
        flashCampaignIds,
      },
    }));
    assert.deepEqual(
      { ok: refus.ok, status: refus.status, error: refus.error },
      { ok: false, status: 409, error: 'RESERVATION_FLASH_DISCORDANTE' }
    );
    assert.equal(refus.campagnes, undefined);
    assert.equal(ligne.quantiteReservee, 1);
  }

  const listeVide = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const repriseHistorique = preparerReservationFlash(demandeReservation({
    flash: {
      groupes: [{
        campaignId: 'campagne-b',
        lignes: [{ productId: '102', contenance: '30ml', quantite: 1, prixFlashCents: 7900 }],
      }],
    },
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', listeVide),
      'campagne-b': campagnePayable('campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 0)),
    },
    ancienneReservation: reservationAncienne('campagne-a', listeVide),
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignId: 'campagne-a',
      flashCampaignIds: [],
    },
  }));
  assert.equal(repriseHistorique.ok, true);
  assert.equal(repriseHistorique.campagnes[0].produitsDetail[0].quantiteReservee, 0);
});

test('une erreur technique inattendue n’est pas convertie en refus de quota', () => {
  const ligne = ligneCompteur('101', '50ml', 99, 5, 0, 0);
  assert.throws(
    () => preparerReservationFlash(demandeReservation({
      flash: {
        groupes: [{
          campaignId: 'campagne-a',
          lignes: [{ productId: '101', contenance: '50ml', quantite: 1, prixFlashCents: 9900 }],
        }],
      },
      campagnesParId: {
        'campagne-a': {
          ...campagnePayable('campagne-a', ligne),
          produitsDetail: [{
            get productId() {
              throw new TypeError('lecture compteur');
            },
            contenance: '50ml',
            prixFlash: 99,
            quotaInitial: 5,
            quantiteReservee: 0,
            quantiteConsommee: 0,
          }],
        },
      },
    })),
    (error) => error instanceof TypeError && error.code !== 'QUOTA_INVALIDE'
  );
  assert.equal(ligne.quantiteReservee, 0);
});

function decisionFlash(reservation, campagne, extra = {}) {
  return {
    reservation,
    campagne,
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: reservation.attemptId,
    paymentIntentId: reservation.paymentIntentId || 'pi_ancien',
    currency: 'eur',
    identiteVerifiee: true,
    campaignIdAttendu: reservation.campaignId,
    documentCampaignId: reservation.campaignId,
    montantRecu: reservation.montantCents,
    montantIntent: reservation.montantCents,
    ...extra,
  };
}

function reservationGroupes(groupes, status = 'reserved') {
  return {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-groupes',
    status,
    paymentIntentId: 'pi_groupes',
    currency: 'eur',
    montantCents: 17800,
    groupes,
  };
}

function ligneGroupe(productId, contenance, prixFlashCents, quantite = 1) {
  return { productId, contenance, quantite, prixFlashCents };
}

function assertSansPlan(decision) {
  assert.equal(decision.action, 'refuser');
  assert.equal(decision.produitsDetail, undefined);
  assert.equal(decision.campagnes, undefined);
}

test('la consommation et la libération historiques restent sur une seule campagne', () => {
  const ligne = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const campagne = campagnePayable('campagne-a', ligne);
  const reservation = reservationAncienne('campagne-a', ligne);
  const consommation = deciderConsommationFlash(decisionFlash(reservation, campagne));
  const liberation = deciderLiberationFlash(decisionFlash(reservation, campagne));

  assert.equal(consommation.action, 'consommer');
  assert.equal(consommation.campagnes, undefined);
  assert.equal(consommation.produitsDetail[0].quantiteReservee, 0);
  assert.equal(consommation.produitsDetail[0].quantiteConsommee, 1);
  assert.equal(liberation.action, 'liberer');
  assert.equal(liberation.campagnes, undefined);
  assert.equal(liberation.produitsDetail[0].quantiteReservee, 0);
  assert.equal(liberation.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(ligne.quantiteReservee, 1);
  assert.equal(ligne.quantiteConsommee, 0);
});

test('deux campagnes sont consommées ou libérées dans un seul plan', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 2, 0);
  const campagnesParId = {
    'campagne-a': campagnePayable('campagne-a', ligneA),
    'campagne-b': campagnePayable('campagne-b', ligneB),
  };
  const reservation = reservationGroupes([
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneGroupe('102', '30ml', 7900, 2)] },
  ]);
  const consommation = deciderConsommationFlash(decisionFlash(reservation, null, { campagnesParId }));
  const liberation = deciderLiberationFlash(decisionFlash(reservation, null, { campagnesParId }));

  assert.equal(consommation.action, 'consommer');
  assert.equal(consommation.produitsDetail, undefined);
  assert.deepEqual(consommation.campagnes.map((entree) => entree.campaignId), ['campagne-a', 'campagne-b']);
  assert.equal(new Set(consommation.campagnes.map((entree) => entree.campaignId)).size, 2);
  assert.equal(consommation.campagnes[0].produitsDetail[0].quantiteReservee, 0);
  assert.equal(consommation.campagnes[0].produitsDetail[0].quantiteConsommee, 1);
  assert.equal(consommation.campagnes[1].produitsDetail[0].quantiteReservee, 0);
  assert.equal(consommation.campagnes[1].produitsDetail[0].quantiteConsommee, 2);
  assert.equal(liberation.action, 'liberer');
  assert.equal(liberation.produitsDetail, undefined);
  assert.deepEqual(liberation.campagnes.map((entree) => entree.campaignId), ['campagne-a', 'campagne-b']);
  assert.equal(liberation.campagnes[0].produitsDetail[0].quantiteReservee, 0);
  assert.equal(liberation.campagnes[1].produitsDetail[0].quantiteReservee, 0);
  assert.equal(liberation.campagnes[1].produitsDetail[0].quantiteConsommee, 0);
  assert.equal(ligneA.quantiteReservee, 1);
  assert.equal(ligneB.quantiteReservee, 2);
});

test('un échec sur la deuxième campagne ne produit aucun plan partiel', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 1, 0, 0);
  const campagnesParId = {
    'campagne-a': campagnePayable('campagne-a', ligneA),
    'campagne-b': campagnePayable('campagne-b', ligneB),
  };
  const reservation = reservationGroupes([
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneGroupe('102', '30ml', 7900)] },
  ]);
  const consommation = deciderConsommationFlash(decisionFlash(reservation, null, { campagnesParId }));
  const liberation = deciderLiberationFlash(decisionFlash(reservation, null, { campagnesParId }));

  assert.equal(consommation.reason, 'QUOTA_INSUFFISANT');
  assertSansPlan(consommation);
  assert.equal(liberation.reason, 'QUOTA_INSUFFISANT');
  assertSansPlan(liberation);
  assert.equal(ligneA.quantiteReservee, 1);
  assert.equal(ligneA.quantiteConsommee, 0);
  assert.equal(ligneB.quantiteReservee, 0);
  assert.equal(campagnesParId['campagne-a'].produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagnesParId['campagne-b'].produitsDetail[0].quantiteReservee, 0);
});

test('une campagne absente, un groupe invalide ou un statut terminal refuse tout le plan', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 1);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 1, 0);
  const reservation = reservationGroupes([
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneGroupe('102', '30ml', 7900)] },
  ]);
  const incomplete = deciderConsommationFlash(decisionFlash(reservation, null, {
    campagnesParId: { 'campagne-a': campagnePayable('campagne-a', ligneA) },
  }));
  assert.equal(incomplete.reason, 'Campagne flash introuvable.');
  assertSansPlan(incomplete);
  assert.equal(ligneA.quantiteReservee, 1);

  const dupliquee = deciderLiberationFlash(decisionFlash(reservationGroupes([
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
  ]), null, {
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneB),
    },
  }));
  assert.equal(dupliquee.reason, 'RESERVATION_GROUPE_DUPLIQUE');
  assertSansPlan(dupliquee);

  const illisible = deciderConsommationFlash(decisionFlash(
    reservationGroupes([]),
    campagnePayable('campagne-a', ligneA)
  ));
  assert.equal(illisible.reason, 'RESERVATION_FLASH_ILLISIBLE');
  assertSansPlan(illisible);

  const dejaConsommee = {
    ...reservation,
    status: 'consumed',
  };
  const secondeConsommation = deciderConsommationFlash(decisionFlash(dejaConsommee, null, {
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneB),
    },
  }));
  assert.equal(secondeConsommation.action, 'deja');
  assert.equal(secondeConsommation.campagnes, undefined);
  assert.equal(ligneA.quantiteConsommee, 1);

  const paiementDifferent = deciderConsommationFlash(decisionFlash(dejaConsommee, null, {
    paymentIntentId: 'pi_different',
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneB),
    },
  }));
  assert.equal(paiementDifferent.action, 'refuser');
  assert.equal(paiementDifferent.campagnes, undefined);
  assert.equal(ligneA.quantiteConsommee, 1);

  const dejaLiberee = reservationGroupes([
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
  ], 'released');
  const secondeLiberation = deciderLiberationFlash(decisionFlash(
    dejaLiberee,
    campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 1))
  ));
  assert.equal(secondeLiberation.action, 'deja');
  assert.equal(secondeLiberation.campagnes, undefined);

  const liberationConsommee = deciderLiberationFlash(decisionFlash(dejaConsommee, null, {
    campagnesParId: {
      'campagne-a': campagnePayable('campagne-a', ligneA),
      'campagne-b': campagnePayable('campagne-b', ligneB),
    },
  }));
  assert.equal(liberationConsommee.action, 'refuser');
  assert.equal(liberationConsommee.reason, 'Réservation flash dans un état terminal');
  assert.equal(liberationConsommee.campagnes, undefined);
  assert.equal(ligneA.quantiteConsommee, 1);
});

test('une erreur technique pendant la consommation de plusieurs campagnes est propagée', () => {
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const reservation = reservationGroupes([
    { campaignId: 'campagne-a', lignes: [ligneGroupe('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneGroupe('102', '30ml', 7900)] },
  ]);
  assert.throws(
    () => deciderConsommationFlash(decisionFlash(reservation, null, {
      campagnesParId: {
        'campagne-a': campagnePayable('campagne-a', ligneA),
        'campagne-b': {
          campaignId: 'campagne-b',
          produitsDetail: [{
            get productId() {
              throw new TypeError('lecture compteur');
            },
            contenance: '30ml',
            prixFlash: 79,
            quotaInitial: 5,
            quantiteReservee: 1,
            quantiteConsommee: 0,
          }],
        },
      },
    })),
    (error) => error instanceof TypeError && error.code !== 'QUOTA_INVALIDE'
  );
  assert.equal(ligneA.quantiteReservee, 1);
  assert.equal(ligneA.quantiteConsommee, 0);
});

test('plusieurs lignes d’une même campagne produisent une seule entrée', () => {
  const ligne50 = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligne30 = ligneCompteur('101', '30ml', 79, 5, 1, 0);
  const campagne = {
    ...campagnePayable('campagne-a', ligne50),
    produitsDetail: [{ ...ligne50 }, { ...ligne30 }],
  };
  const reservation = reservationGroupes([
    {
      campaignId: 'campagne-a',
      lignes: [
        ligneGroupe('101', '50ml', 9900),
        ligneGroupe('101', '30ml', 7900),
      ],
    },
  ], 'reserved');
  reservation.montantCents = 17800;
  const consommation = deciderConsommationFlash(decisionFlash(reservation, campagne, {
    campaignIdAttendu: 'campagne-a',
    documentCampaignId: 'campagne-a',
  }));
  assert.equal(consommation.action, 'consommer');
  assert.equal(consommation.campagnes.length, 1);
  assert.equal(consommation.campagnes[0].campaignId, 'campagne-a');
  assert.equal(consommation.campagnes[0].produitsDetail[0].quantiteConsommee, 1);
  assert.equal(consommation.campagnes[0].produitsDetail[1].quantiteConsommee, 1);
  assert.equal(consommation.produitsDetail, consommation.campagnes[0].produitsDetail);
  assert.equal(ligne50.quantiteReservee, 1);
  assert.equal(ligne30.quantiteReservee, 1);
});

function chargerRevaliderFlashTransaction() {
  const source = fs.readFileSync(path.join(dossier, 'services/stripePaymentTransactions.js'), 'utf8');
  const debut = source.indexOf('function verifierObjetPaymentIntent');
  const fin = source.indexOf('function codeTransactionFirestore');
  assert.ok(debut > 0 && fin > debut);
  return new Function(
    'normaliserGroupesReservation',
    `${source.slice(debut, fin)}\nreturn revaliderFlashTransaction;`
  )(normaliserGroupesReservation);
}

const revaliderFlashTransaction = chargerRevaliderFlashTransaction();

function argumentsRevalidation(reservation, tentative = {}, ecarts = {}) {
  const uid = 'client-1';
  const commandeId = 'cmd-1';
  const attemptId = 'attempt-1';
  const paymentIntentId = 'pi_1';
  const montant = 17800;
  const identifiant = reservation.campaignId || reservation.groupes?.[0]?.campaignId;
  return {
    tentative: {
      attemptId,
      amountCents: montant,
      paymentIntentId,
      flashCampaignId: identifiant,
      ...tentative,
    },
    reservation,
    campagne: ecarts.campagne === undefined
      ? { campaignId: identifiant }
      : ecarts.campagne,
    documentCampaignId: ecarts.documentCampaignId === undefined
      ? identifiant
      : ecarts.documentCampaignId,
    intent: {
      id: paymentIntentId,
      amount: montant,
      amount_received: montant,
      currency: 'eur',
      status: 'succeeded',
      metadata: { uid, commandeId, attemptId },
      ...(ecarts.intent || {}),
    },
    typeEvenement: 'payment_intent.succeeded',
    uid,
    commandeId,
    attemptId,
    paymentIntentId,
    ...(ecarts.appel || {}),
  };
}

test('la revalidation historique reste limitée à une campagne', () => {
  const reservation = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [{ productId: '101', contenance: '50ml', quantite: 1 }],
  };
  assert.equal(revaliderFlashTransaction(argumentsRevalidation(reservation)), null);
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(reservation, { flashCampaignId: 'autre' })),
    'Identifiants de campagne incohérents'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(reservation, {}, {
      intent: { id: 'pi_autre' },
    })),
    'PaymentIntent relu différent de l’événement'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation({ ...reservation, montantCents: 100 })),
    'Réservation flash non correspondante'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation({ ...reservation, currency: 'usd' })),
    'Réservation flash non correspondante'
  );
});

test('la revalidation des groupes exige la liste complète des campagnes', () => {
  const ligne = (prix) => ({ productId: '101', contenance: '50ml', quantite: 1, prixFlashCents: prix });
  const unGroupe = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    montantCents: 17800,
    paymentIntentId: 'pi_1',
    campaignId: 'campagne-a',
    lignes: [ligne(9900)],
    groupes: [{ campaignId: 'campagne-a', lignes: [ligne(9900)] }],
  };
  assert.equal(revaliderFlashTransaction(argumentsRevalidation(unGroupe)), null);
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(unGroupe, {
      flashCampaignId: 'ignore',
      flashCampaignIds: [' campagne-a '],
    })),
    null
  );

  const deuxGroupes = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    montantCents: 17800,
    paymentIntentId: 'pi_1',
    groupes: [
      { campaignId: 'campagne-a', lignes: [ligne(9900)] },
      { campaignId: 'campagne-b', lignes: [ligne(7900)] },
    ],
  };
  assert.equal(deuxGroupes.campaignId, undefined);
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(deuxGroupes, {
      flashCampaignId: undefined,
      flashCampaignIds: ['campagne-b', 'campagne-a'],
    }, { campagne: null, documentCampaignId: '' })),
    null
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(deuxGroupes, {
      flashCampaignIds: ['campagne-a'],
    }, { campagne: null, documentCampaignId: '' })),
    'Identifiants de campagne incohérents'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(deuxGroupes, {
      flashCampaignId: 'campagne-a',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    }, { campagne: null, documentCampaignId: '' })),
    'Identifiants de campagne incohérents'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(deuxGroupes, {
      flashCampaignId: 'campagne-a',
      flashCampaignIds: undefined,
    }, { campagne: null, documentCampaignId: '' })),
    'Identifiants de campagne incohérents'
  );
  for (const flashCampaignIds of [
    ['campagne-a', ''],
    ['campagne-a', '   '],
    ['campagne-a', 12],
    ['campagne-a', 'campagne-a'],
  ]) {
    assert.equal(
      revaliderFlashTransaction(argumentsRevalidation(deuxGroupes, {
        flashCampaignId: 'campagne-a',
        flashCampaignIds,
      }, { campagne: null, documentCampaignId: '' })),
      'Identifiants de campagne incohérents'
    );
  }
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation({
      ...deuxGroupes,
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligne(9900)] },
        { campaignId: 'campagne-c', lignes: [ligne(7900)] },
      ],
    }, {
      flashCampaignId: undefined,
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    }, { campagne: null, documentCampaignId: '' })),
    'Identifiants de campagne incohérents'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation({
      ...deuxGroupes,
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligne(9900)] },
        { campaignId: 'campagne-a', lignes: [ligne(7900)] },
      ],
    }, {
      flashCampaignId: undefined,
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    }, { campagne: null, documentCampaignId: '' })),
    'Identifiants de campagne incohérents'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation(deuxGroupes, {
      flashCampaignId: undefined,
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    }, {
      campagne: null,
      documentCampaignId: '',
      intent: { currency: 'usd' },
    })),
    'Montant ou devise du PaymentIntent incorrect'
  );
  assert.equal(
    revaliderFlashTransaction(argumentsRevalidation({
      ...deuxGroupes,
      montantCents: 100,
    }, {
      flashCampaignId: undefined,
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    }, { campagne: null, documentCampaignId: '' })),
    'Réservation flash non correspondante'
  );
});

function chargerReservationFlashTransaction() {
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const debut = source.indexOf('function refusFlashTransaction');
  const apresDebut = debut >= 0 ? source.slice(debut) : '';
  const relatifApp = apresDebut.search(/\napp\./);
  const fin = relatifApp >= 0
    ? debut + relatifApp
    : source.indexOf("app.post('/create-payment-intent'");
  assert.ok(debut > 0 && fin > debut);
  const tranche = source.slice(debut, fin);
  assert.equal(/\bapp\./.test(tranche), false);
  assert.equal(tranche.includes('async function lireReservationFlash'), true);
  assert.equal(tranche.includes('function ecrireReservationFlash'), true);
  assert.equal(source.includes('CAMPAGNES_FLASH_MULTIPLES'), false);
  return new Function(
    'normaliserGroupesReservation',
    'preparerReservationFlash',
    'deciderLiberationFlash',
    'preparerEtatProjection',
    'FieldValue',
    `${tranche}\nreturn { lireReservationFlash, ecrireReservationFlash };`
  )(
    normaliserGroupesReservation,
    preparerReservationFlash,
    deciderLiberationFlash,
    preparerEtatProjection,
    fieldValueTest
  );
}

const reservationFlashTransaction = chargerReservationFlashTransaction();

function poserCampagne(base, campaignId, ligne) {
  base.poser(`flash_sale_campaigns/${campaignId}`, campagnePayable(campaignId, ligne));
}

function ligneVendue(productId, contenance, prixFlashCents, quantite = 1) {
  return { productId, contenance, quantite, prixFlashCents };
}

async function appliquerReservationFlash(base, champs) {
  return base.db.runTransaction(async (transaction) => {
    const lecture = await reservationFlashTransaction.lireReservationFlash({
      transaction,
      db: base.db,
      recalcul: { flash: champs.flash || null, montantCents: 17800 },
      previousAttempt: champs.previousAttempt || null,
      attemptId: champs.attemptId || 'attempt-nouveau',
      annulationConfirmee: champs.annulationConfirmee === true,
      paymentIntentAnnuleId: champs.paymentIntentAnnuleId || null,
      uid: 'client-1',
      commandeId: 'cmd-1',
      maintenantMs: INSTANT_RESERVATION,
    });
    if (!lecture.ok) return lecture;
    reservationFlashTransaction.ecrireReservationFlash({
      transaction,
      db: base.db,
      planLecture: lecture,
      maintenant: new Date(INSTANT_RESERVATION),
      paymentIntentAnnuleId: champs.paymentIntentAnnuleId || null,
      uid: 'client-1',
      commandeId: 'cmd-1',
      attemptId: champs.attemptId || 'attempt-nouveau',
      montantCents: 17800,
    });
    return lecture;
  });
}

function ecrituresFlash(base) {
  return base.historique.at(-1).filter((operation) => (
    operation.type === 'update' || operation.type === 'create'
  ));
}

test('la transaction réserve plusieurs campagnes une seule fois', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 0, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 0, 0);
  const ligneC = ligneCompteur('103', '100ml', 109, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  poserCampagne(base, 'campagne-c', ligneC);
  const deux = await appliquerReservationFlash(base, {
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ],
    },
  });
  assert.equal(deux.ok, true);
  assert.equal(deux.champsTentative.flashCampaignId, undefined);
  assert.deepEqual(deux.champsTentative.flashCampaignIds, ['campagne-a', 'campagne-b']);
  const documentDeux = base.lireChemin('flash_sale_reservations/attempt-nouveau');
  assert.equal(documentDeux.campaignId, undefined);
  assert.equal(documentDeux.lignes, undefined);
  assert.deepEqual(documentDeux.groupes.map((groupe) => groupe.campaignId), ['campagne-a', 'campagne-b']);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 1);
  const misesAJour = ecrituresFlash(base).filter((operation) => operation.type === 'update');
  assert.deepEqual(misesAJour.map((operation) => operation.path), [
    'flash_sale_campaigns/campagne-a',
    'flash_sale_campaigns/campagne-b',
  ]);
  operationsSansLectureApresEcriture(base.historique.at(-1));

  const trois = await appliquerReservationFlash(base, {
    attemptId: 'attempt-trois',
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
        { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
      ],
    },
  });
  assert.equal(trois.ok, true);
  assert.equal(trois.champsTentative.flashCampaignId, undefined);
  assert.equal(trois.champsTentative.flashCampaignIds.length, 3);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-trois').campaignId, undefined);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 1);
});

test('une campagne partagée ou une ancienne réservation multi-groupes ne s’écrit qu’une fois', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 1, 0);
  const ligneC = ligneCompteur('103', '100ml', 109, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  poserCampagne(base, 'campagne-c', ligneC);
  base.poser('flash_sale_reservations/attempt-ancien', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-ancien',
    status: 'reserved',
    paymentIntentId: 'pi_ancien',
    currency: 'eur',
    montantCents: 17800,
    groupes: [
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
      { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    ],
  });
  const resultat = await appliquerReservationFlash(base, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
    flash: {
      groupes: [
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
        { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
      ],
    },
  });
  assert.equal(resultat.ok, true);
  assert.equal(resultat.champsTentative.flashCampaignId, undefined);
  assert.deepEqual(resultat.champsTentative.flashCampaignIds, ['campagne-b', 'campagne-c']);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'released');
  const nouveau = base.lireChemin('flash_sale_reservations/attempt-nouveau');
  assert.equal(nouveau.campaignId, undefined);
  assert.deepEqual(nouveau.groupes.map((groupe) => groupe.campaignId), ['campagne-b', 'campagne-c']);
  const campagnesEcrites = ecrituresFlash(base)
    .filter((operation) => operation.path.startsWith('flash_sale_campaigns/'))
    .map((operation) => operation.path);
  assert.deepEqual(campagnesEcrites, [
    'flash_sale_campaigns/campagne-a',
    'flash_sale_campaigns/campagne-b',
    'flash_sale_campaigns/campagne-c',
  ]);
  operationsSansLectureApresEcriture(base.historique.at(-1));
});

test('un plan flash refusé n’écrit aucune campagne', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 1, 1, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  const quota = await appliquerReservationFlash(base, {
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ],
    },
  });
  assert.equal(quota.ok, false);
  assert.equal(quota.error, 'CAMPAGNE_EPUISEE');
  assert.equal(ecrituresFlash(base).length, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);

  const absente = await appliquerReservationFlash(base, {
    attemptId: 'attempt-absente',
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-absente', lignes: [ligneVendue('102', '30ml', 7900)] },
      ],
    },
  });
  assert.equal(absente.ok, false);
  assert.equal(ecrituresFlash(base).length, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);

  const invalide = await appliquerReservationFlash(base, {
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignIds: ['campagne-a', ''] },
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
      ],
    },
  });
  assert.equal(invalide.ok, false);
  assert.equal(invalide.error, 'RESERVATION_FLASH_DISCORDANTE');
  assert.equal(ecrituresFlash(base).length, 0);
});

test('la transaction historique et un conflit restent sans double réservation', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  base.poser('flash_sale_reservations/attempt-ancien', reservationAncienne('campagne-a', ligneA));
  const historique = await appliquerReservationFlash(base, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
    flash: {
      campaignId: 'campagne-b',
      lignes: [ligneVendue('102', '30ml', 7900)],
    },
  });
  assert.equal(historique.ok, true);
  assert.deepEqual(historique.champsTentative, { flashCampaignId: 'campagne-b' });
  const document = base.lireChemin('flash_sale_reservations/attempt-nouveau');
  assert.equal(document.campaignId, 'campagne-b');
  assert.equal(document.groupes, undefined);
  assert.equal(document.lignes[0].prixFlashCents, 7900);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 1);

  const course = creerFausseBase();
  poserCampagne(course, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 0));
  const flash = {
    groupes: [
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    ],
  };
  await Promise.all([
    appliquerReservationFlash(course, { flash, attemptId: 'attempt-1' }),
    appliquerReservationFlash(course, { flash, attemptId: 'attempt-2' }),
  ]);
  assert.equal(course.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 2);
  assert.ok(course.lireConflits() >= 1);
});

function reservationMulti(groupes, status = 'reserved') {
  return {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-ancien',
    status,
    paymentIntentId: 'pi_ancien',
    currency: 'eur',
    montantCents: 17800,
    groupes,
  };
}

function flashDeuxGroupes() {
  return {
    groupes: [
      { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
      { campaignId: 'campagne-d', lignes: [ligneVendue('104', '30ml', 7900)] },
    ],
  };
}

test('une liste de tentative incohérente ne modifie aucun quota', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 1, 0);
  const ligneC = ligneCompteur('103', '100ml', 109, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  poserCampagne(base, 'campagne-c', ligneC);
  const ancienne = reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]);
  base.poser('flash_sale_reservations/attempt-ancien', ancienne);
  const resultat = await appliquerReservationFlash(base, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignIds: ['campagne-a', 'campagne-c'],
    },
    flash: {
      groupes: [
        { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
      ],
    },
  });
  assert.equal(resultat.ok, false);
  assert.equal(resultat.error, 'RESERVATION_FLASH_DISCORDANTE');
  assert.equal(resultat.plan, undefined);
  assert.equal(resultat.campagnes, undefined);
  assert.equal(ecrituresFlash(base).length, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'reserved');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);
});

test('une ancienne réservation mal formée est refusée sans écriture', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneC = ligneCompteur('103', '100ml', 109, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-c', ligneC);
  base.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  const resultat = await appliquerReservationFlash(base, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
    flash: flashDeuxGroupes(),
  });
  assert.equal(resultat.ok, false);
  assert.equal(resultat.error, 'RESERVATION_CAMPAGNE_ABSENTE');
  assert.equal(resultat.plan, undefined);
  assert.equal(ecrituresFlash(base).length, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'reserved');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);
});

test('une ancienne réservation consommée ne peut pas être remplacée', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 0, 1);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 0, 1);
  const ligneC = ligneCompteur('103', '100ml', 109, 5, 0, 0);
  const ligneD = ligneCompteur('104', '30ml', 79, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  poserCampagne(base, 'campagne-c', ligneC);
  poserCampagne(base, 'campagne-d', ligneD);
  base.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ], 'consumed'));
  const resultat = await appliquerReservationFlash(base, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
    flash: flashDeuxGroupes(),
  });
  assert.equal(resultat.ok, false);
  assert.equal(resultat.error, 'RESERVATION_DEJA_CONSOMMEE');
  assert.equal(resultat.plan, undefined);
  assert.equal(ecrituresFlash(base).length, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-d').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'consumed');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);
});

test('une annulation Stripe non confirmée bloque le remplacement', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 1, 0);
  const ligneC = ligneCompteur('103', '100ml', 109, 5, 0, 0);
  const ligneD = ligneCompteur('104', '30ml', 79, 5, 0, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  poserCampagne(base, 'campagne-c', ligneC);
  poserCampagne(base, 'campagne-d', ligneD);
  base.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  const resultat = await appliquerReservationFlash(base, {
    previousAttempt: {
      attemptId: 'attempt-ancien',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
    flash: flashDeuxGroupes(),
  });
  assert.equal(resultat.ok, false);
  assert.equal(resultat.error, 'ANCIENNE_RESERVATION_A_VERIFIER');
  assert.equal(resultat.plan, undefined);
  assert.equal(ecrituresFlash(base).length, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-d').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'reserved');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);
});

test('une commande sans flash libère une ancienne réservation identifiée par ses campagnes', async () => {
  const base = creerFausseBase();
  const ligneA = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  const ligneB = ligneCompteur('102', '30ml', 79, 5, 2, 0);
  poserCampagne(base, 'campagne-a', ligneA);
  poserCampagne(base, 'campagne-b', ligneB);
  base.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900, 2)] },
  ]));
  const resultat = await appliquerReservationFlash(base, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
  });
  assert.equal(resultat.ok, true);
  assert.deepEqual(resultat.champsTentative, {});
  assert.equal(resultat.plan.creer, false);
  assert.equal(resultat.plan.liberer, true);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'released');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);
  operationsSansLectureApresEcriture(base.historique.at(-1));
});

function chargerSuccesPaiement() {
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const statuts = source.slice(
    source.indexOf('const STATUTS_PAYABLES'),
    source.indexOf('const STATUTS_COMMANDE')
  );
  assert.ok(statuts.includes('const STATUTS_PAYABLES'));
  const estStatutPayable = new Function(
    `${statuts}\nreturn function estStatutPayable(statut) { return STATUTS_PAYABLES.includes(String(statut || '').trim().toLowerCase()); };`
  )();
  return creerServiceTransactionsPaiement({
    FieldValue: fieldValueTest,
    lirePaymentIntentStripe: async () => {
      throw new Error('lecture Stripe non utilisée dans ce test');
    },
    classerErreurLectureStripe: () => 'definitif',
    stripeSimule: false,
    estStatutPayable,
    normaliserGroupesReservation,
    deciderConsommationFlash,
    deciderLiberationFlash,
    preparerEtatProjection,
  }).transactionPaymentIntentSucceeded;
}

const traiterSuccesPaiement = chargerSuccesPaiement();

function chargerAnnulationPaiement() {
  return creerServiceTransactionsPaiement({
    FieldValue: fieldValueTest,
    lirePaymentIntentStripe: async () => {
      throw new Error('lecture Stripe non utilisée dans ce test');
    },
    classerErreurLectureStripe: () => 'definitif',
    stripeSimule: false,
    estStatutPayable: () => false,
    normaliserGroupesReservation,
    deciderConsommationFlash,
    deciderLiberationFlash,
    preparerEtatProjection,
  }).transactionPaymentIntentCanceled;
}

const traiterAnnulationPaiement = chargerAnnulationPaiement();

function intentSucces(attemptId, montant = 17800, ecarts = {}) {
  return {
    id: 'pi_1',
    amount: montant,
    amount_received: montant,
    currency: 'eur',
    status: 'succeeded',
    metadata: { uid: 'client-1', commandeId: 'cmd-1', attemptId },
    ...ecarts,
  };
}

function verificationSucces(intent) {
  return { etat: 'confirme', montant: intent.amount_received, intent };
}

async function recevoirSucces(base, champs) {
  const attemptId = champs.attemptId || 'attempt-1';
  let paymentIntent = champs.paymentIntent || intentSucces(attemptId, champs.montant);
  if (!champs.paymentIntent) {
    const tentative = base.lireChemin('commandes/cmd-1')?.paymentCreationAttempt;
    if (tentative?.generation && tentative?.incarnation) {
      paymentIntent = {
        ...paymentIntent,
        metadata: {
          ...paymentIntent.metadata,
          generation: tentative.generation,
          incarnation: tentative.incarnation,
        },
      };
    }
  }
  return base.db.runTransaction((transaction) => traiterSuccesPaiement({
    transaction,
    db: base.db,
    eventRef: base.db.collection('stripe_webhook_events').doc(champs.eventId || 'evt-1'),
    commandeRef: base.db.collection('commandes').doc('cmd-1'),
    paymentIntent,
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId,
    verificationFlash: champs.verificationFlash || verificationSucces(paymentIntent),
    typeEvenement: 'payment_intent.succeeded',
  }));
}

function poserCommandeFlash(base, tentative) {
  base.poser('commandes/cmd-1', {
    userId: 'client-1',
    statut: 'en_attente',
    paymentCreationAttempt: {
      attemptId: 'attempt-1',
      status: 'created',
      amountCents: 17800,
      paymentIntentId: 'pi_1',
      ...tentative,
    },
  });
}

function reservationSucces(groupes) {
  return {
    ...reservationMulti(groupes),
    attemptId: 'attempt-1',
    paymentIntentId: 'pi_1',
  };
}

test('le webhook de succès consomme une réservation historique et une réservation à un groupe', async () => {
  const historique = creerFausseBase();
  const ligne = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  poserCampagne(historique, 'campagne-a', ligne);
  poserCommandeFlash(historique, { flashCampaignId: 'campagne-a' });
  historique.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirSucces(historique, {});
  assert.equal(historique.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(historique.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').groupes, undefined);
  assert.equal(historique.lireChemin('commandes/cmd-1').statut, 'payée');
  operationsSansLectureApresEcriture(historique.historique.at(-1));

  const unGroupe = creerFausseBase();
  poserCampagne(unGroupe, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(unGroupe, { flashCampaignId: 'campagne-a' });
  unGroupe.poser('flash_sale_reservations/attempt-1', {
    ...reservationSucces([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    ]),
    campaignId: 'campagne-a',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirSucces(unGroupe, {});
  assert.equal(unGroupe.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(unGroupe.lireChemin('commandes/cmd-1').statut, 'payée');
});

test('le webhook de succès consomme deux puis trois campagnes', async () => {
  const deux = creerFausseBase();
  poserCampagne(deux, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(deux, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 2, 0));
  poserCommandeFlash(deux, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  deux.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900, 2)] },
  ]));
  await recevoirSucces(deux, {});
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteConsommee, 2);
  assert.equal(deux.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(deux.lireChemin('flash_sale_reservations/attempt-1').campaignId, undefined);
  assert.equal(deux.lireChemin('commandes/cmd-1').statut, 'payée');
  assert.deepEqual(
    deux.historique.at(-1)
      .filter((operation) => operation.type === 'update' && operation.path.startsWith('flash_sale_campaigns/'))
      .map((operation) => operation.path),
    ['flash_sale_campaigns/campagne-a', 'flash_sale_campaigns/campagne-b']
  );

  const trois = creerFausseBase();
  poserCampagne(trois, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(trois, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(trois, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 1, 0));
  poserCommandeFlash(trois, { flashCampaignIds: ['campagne-a', 'campagne-b', 'campagne-c'] });
  trois.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  await recevoirSucces(trois, {});
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(trois.lireChemin('flash_sale_reservations/attempt-1').campaignId, undefined);
  assert.equal(trois.lireChemin('commandes/cmd-1').statut, 'payée');
});

test('un succès refusé ne consomme aucun quota et ne marque pas la commande payée', async () => {
  const absente = creerFausseBase();
  poserCampagne(absente, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(absente, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  absente.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirSucces(absente, {});
  assert.equal(absente.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(absente.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 0);
  assert.equal(absente.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(absente.lireChemin('commandes/cmd-1').statut, 'en_attente');
  assert.equal(absente.lireChemin('stripe_webhook_events/evt-1').status, 'rejected');

  const invalide = creerFausseBase();
  poserCampagne(invalide, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(invalide, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  invalide.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirSucces(invalide, {});
  assert.equal(invalide.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(invalide.lireChemin('commandes/cmd-1').statut, 'en_attente');

  const quota = creerFausseBase();
  poserCampagne(quota, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(quota, 'campagne-b', ligneCompteur('102', '30ml', 79, 1, 0, 0));
  poserCommandeFlash(quota, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  quota.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirSucces(quota, {});
  assert.equal(quota.lireChemin('stripe_webhook_events/evt-1').reason, 'QUOTA_INSUFFISANT');
  assert.equal(quota.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(quota.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 0);
  assert.equal(quota.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(quota.lireChemin('commandes/cmd-1').statut, 'en_attente');

  const liberee = creerFausseBase();
  poserCampagne(liberee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 0));
  poserCommandeFlash(liberee, { flashCampaignId: 'campagne-a' });
  liberee.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'released',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirSucces(liberee, {});
  assert.equal(liberee.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 0);
  assert.equal(liberee.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(liberee.lireChemin('commandes/cmd-1').statut, 'en_attente');

  const autreIntent = creerFausseBase();
  poserCampagne(autreIntent, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(autreIntent, { flashCampaignId: 'campagne-a' });
  autreIntent.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_autre',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirSucces(autreIntent, {});
  assert.equal(autreIntent.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(autreIntent.lireChemin('commandes/cmd-1').statut, 'en_attente');

  const montant = creerFausseBase();
  poserCampagne(montant, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(montant, { flashCampaignId: 'campagne-a' });
  montant.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 100,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirSucces(montant, { montant: 100, paymentIntent: intentSucces('attempt-1', 100) });
  assert.equal(montant.lireChemin('stripe_webhook_events/evt-1').reason, 'Montant ou devise incorrect');
  assert.equal(montant.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(montant.lireChemin('commandes/cmd-1').statut, 'en_attente');

  const devise = creerFausseBase();
  poserCampagne(devise, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(devise, { flashCampaignId: 'campagne-a' });
  await recevoirSucces(devise, {
    paymentIntent: intentSucces('attempt-1', 17800, { currency: 'usd' }),
  });
  assert.equal(devise.lireChemin('stripe_webhook_events/evt-1').reason, 'Montant ou devise incorrect');
  assert.equal(devise.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(devise.lireChemin('commandes/cmd-1').statut, 'en_attente');
});

test('le webhook de succès reste idempotent et accepte une tentative encore ouverte', async () => {
  const base = creerFausseBase();
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(base, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCommandeFlash(base, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  base.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirSucces(base, { eventId: 'evt-1' });
  await recevoirSucces(base, { eventId: 'evt-1' });
  await recevoirSucces(base, { eventId: 'evt-2' });
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(base.lireChemin('stripe_webhook_events/evt-2').status, 'already_paid');

  const deja = creerFausseBase();
  poserCampagne(deja, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 1));
  deja.poser('commandes/cmd-1', {
    userId: 'client-1',
    statut: 'payée',
    stripePaymentIntentId: 'pi_1',
    paymentCreationAttempt: {
      attemptId: 'attempt-1',
      status: 'succeeded',
      amountCents: 17800,
      paymentIntentId: 'pi_1',
      flashCampaignId: 'campagne-a',
    },
  });
  deja.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'consumed',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirSucces(deja, { eventId: 'evt-deja' });
  assert.equal(deja.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(deja.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);

  for (const status of ['creating', 'uncertain']) {
    const ouvert = creerFausseBase();
    poserCampagne(ouvert, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
    ouvert.poser('commandes/cmd-1', {
      userId: 'client-1',
      statut: 'en_attente',
      paymentCreationAttempt: {
        attemptId: 'attempt-1',
        status,
        amountCents: 17800,
        flashCampaignId: 'campagne-a',
      },
    });
    ouvert.poser('flash_sale_reservations/attempt-1', {
      uid: 'client-1',
      commandeId: 'cmd-1',
      attemptId: 'attempt-1',
      currency: 'eur',
      status: 'reserved',
      montantCents: 17800,
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    });
    await recevoirSucces(ouvert, { eventId: `evt-${status}` });
    assert.equal(ouvert.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
    assert.equal(ouvert.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
    assert.equal(ouvert.lireChemin('commandes/cmd-1').statut, 'payée');
    assert.equal(ouvert.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'succeeded');
  }
});

function intentAnnulation(attemptId, montant = 17800, ecarts = {}) {
  return {
    id: 'pi_1',
    amount: montant,
    currency: 'eur',
    status: 'canceled',
    metadata: { uid: 'client-1', commandeId: 'cmd-1', attemptId },
    ...ecarts,
  };
}

function verificationAnnulation(intent) {
  return { etat: 'confirme', montant: intent.amount, intent };
}

async function recevoirAnnulation(base, champs) {
  const attemptId = champs.attemptId || 'attempt-1';
  let paymentIntent = champs.paymentIntent || intentAnnulation(attemptId, champs.montant);
  if (!champs.paymentIntent) {
    const tentative = base.lireChemin('commandes/cmd-1')?.paymentCreationAttempt;
    if (tentative?.generation && tentative?.incarnation) {
      paymentIntent = {
        ...paymentIntent,
        metadata: {
          ...paymentIntent.metadata,
          generation: tentative.generation,
          incarnation: tentative.incarnation,
        },
      };
    }
  }
  return base.db.runTransaction((transaction) => traiterAnnulationPaiement({
    transaction,
    db: base.db,
    eventRef: base.db.collection('stripe_webhook_events').doc(champs.eventId || 'evt-1'),
    commandeRef: base.db.collection('commandes').doc('cmd-1'),
    paymentIntent,
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId,
    verificationFlash: champs.verificationFlash || verificationAnnulation(paymentIntent),
  }));
}

function quotasInchanges(base, attendus) {
  for (const [campaignId, reserved, consommee] of attendus) {
    const ligne = base.lireChemin(`flash_sale_campaigns/${campaignId}`).produitsDetail[0];
    assert.equal(ligne.quantiteReservee, reserved);
    assert.equal(ligne.quantiteConsommee, consommee);
  }
}

test('le webhook d’annulation libère une réservation historique et une réservation à un groupe', async () => {
  const historique = creerFausseBase();
  poserCampagne(historique, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(historique, { flashCampaignId: 'campagne-a' });
  historique.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirAnnulation(historique, {});
  assert.equal(historique.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(historique.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 0);
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').groupes, undefined);
  assert.equal(historique.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(historique.lireChemin('commandes/cmd-1').statut, 'en_attente');
  assert.equal(historique.lireChemin('stripe_webhook_events/evt-1').status, 'processed');
  operationsSansLectureApresEcriture(historique.historique.at(-1));

  const unGroupe = creerFausseBase();
  poserCampagne(unGroupe, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(unGroupe, { flashCampaignId: 'campagne-a' });
  unGroupe.poser('flash_sale_reservations/attempt-1', {
    ...reservationSucces([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    ]),
    campaignId: 'campagne-a',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirAnnulation(unGroupe, {});
  assert.equal(unGroupe.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(unGroupe.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  const ecrituresUnGroupe = ecrituresFlash(unGroupe).filter((operation) => (
    operation.path === 'flash_sale_campaigns/campagne-a'
  ));
  assert.equal(ecrituresUnGroupe.length, 1);
});

test('le webhook d’annulation libère deux puis trois campagnes dans une seule transaction', async () => {
  const deux = creerFausseBase();
  poserCampagne(deux, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(deux, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 2, 0));
  poserCommandeFlash(deux, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  deux.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900, 2)] },
  ]));
  await recevoirAnnulation(deux, {});
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 0);
  assert.equal(deux.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(deux.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(deux.lireChemin('stripe_webhook_events/evt-1').status, 'processed');
  const cheminsDeux = ecrituresFlash(deux)
    .filter((operation) => operation.path.startsWith('flash_sale_campaigns/'))
    .map((operation) => operation.path);
  assert.deepEqual(cheminsDeux, [
    'flash_sale_campaigns/campagne-a',
    'flash_sale_campaigns/campagne-b',
  ]);
  operationsSansLectureApresEcriture(deux.historique.at(-1));

  const trois = creerFausseBase();
  poserCampagne(trois, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(trois, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(trois, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 1, 0));
  poserCommandeFlash(trois, { flashCampaignIds: ['campagne-c', 'campagne-a', 'campagne-b'] });
  trois.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  await recevoirAnnulation(trois, {});
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  const cheminsTrois = ecrituresFlash(trois)
    .filter((operation) => operation.path.startsWith('flash_sale_campaigns/'))
    .map((operation) => operation.path);
  assert.equal(cheminsTrois.length, 3);
  assert.equal(new Set(cheminsTrois).size, 3);
});

test('une annulation refuse le plan entier si un groupe est inutilisable', async () => {
  const absente = creerFausseBase();
  poserCampagne(absente, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(absente, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  absente.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirAnnulation(absente, {});
  quotasInchanges(absente, [['campagne-a', 1, 0]]);
  assert.equal(absente.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(absente.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(absente.lireChemin('stripe_webhook_events/evt-1').status, 'rejected');
  assert.equal(absente.lireChemin('stripe_webhook_events/evt-1').reason, 'Campagne flash introuvable.');

  const invalide = creerFausseBase();
  poserCampagne(invalide, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(invalide, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  invalide.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirAnnulation(invalide, {});
  quotasInchanges(invalide, [['campagne-a', 1, 0]]);
  assert.equal(invalide.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(invalide.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(invalide.lireChemin('stripe_webhook_events/evt-1').status, 'rejected');
  assert.equal(
    invalide.lireChemin('stripe_webhook_events/evt-1').reason,
    'Identifiant de campagne absent dans la réservation.'
  );

  const quota = creerFausseBase();
  poserCampagne(quota, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(quota, 'campagne-b', ligneCompteur('102', '30ml', 79, 1, 0, 0));
  poserCommandeFlash(quota, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  quota.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirAnnulation(quota, {});
  quotasInchanges(quota, [['campagne-a', 1, 0], ['campagne-b', 0, 0]]);
  assert.equal(quota.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(quota.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(quota.lireChemin('stripe_webhook_events/evt-1').status, 'rejected');
  assert.equal(quota.lireChemin('stripe_webhook_events/evt-1').reason, 'QUOTA_INSUFFISANT');
});

test('une annulation refuse une réservation consommée, un autre PaymentIntent, un montant ou une devise', async () => {
  const consommee = creerFausseBase();
  poserCampagne(consommee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 1));
  poserCampagne(consommee, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 1));
  poserCommandeFlash(consommee, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  consommee.poser('flash_sale_reservations/attempt-1', {
    ...reservationSucces([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
      { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    ]),
    status: 'consumed',
  });
  await recevoirAnnulation(consommee, {});
  quotasInchanges(consommee, [['campagne-a', 0, 1], ['campagne-b', 0, 1]]);
  assert.equal(consommee.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(consommee.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(consommee.lireChemin('stripe_webhook_events/evt-1').status, 'rejected');

  const autreIntent = creerFausseBase();
  poserCampagne(autreIntent, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(autreIntent, { flashCampaignId: 'campagne-a' });
  autreIntent.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_autre',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirAnnulation(autreIntent, {});
  quotasInchanges(autreIntent, [['campagne-a', 1, 0]]);
  assert.equal(autreIntent.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(autreIntent.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(
    autreIntent.lireChemin('stripe_webhook_events/evt-1').reason,
    'PaymentIntent différent de la réservation'
  );

  const montant = creerFausseBase();
  poserCampagne(montant, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(montant, { flashCampaignId: 'campagne-a' });
  montant.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  const intentMontant = intentAnnulation('attempt-1', 17800);
  await recevoirAnnulation(montant, {
    paymentIntent: { ...intentMontant, amount: 100 },
    verificationFlash: verificationAnnulation(intentMontant),
  });
  quotasInchanges(montant, [['campagne-a', 1, 0]]);
  assert.equal(montant.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(
    montant.lireChemin('stripe_webhook_events/evt-1').reason,
    'Montant ou devise incorrect'
  );

  const devise = creerFausseBase();
  poserCampagne(devise, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(devise, { flashCampaignId: 'campagne-a' });
  devise.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  const intentDevise = intentAnnulation('attempt-1', 17800, { currency: 'usd' });
  await recevoirAnnulation(devise, {
    paymentIntent: intentDevise,
    verificationFlash: verificationAnnulation(intentDevise),
  });
  quotasInchanges(devise, [['campagne-a', 1, 0]]);
  assert.equal(devise.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(
    devise.lireChemin('stripe_webhook_events/evt-1').reason,
    'Montant ou devise incorrect'
  );
});

test('une annulation déjà libérée, dupliquée ou payée ne décrémente pas les quotas', async () => {
  const liberee = creerFausseBase();
  poserCampagne(liberee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 0));
  poserCampagne(liberee, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 0));
  poserCommandeFlash(liberee, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  liberee.poser('flash_sale_reservations/attempt-1', {
    ...reservationSucces([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
      { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    ]),
    status: 'released',
  });
  await recevoirAnnulation(liberee, {});
  quotasInchanges(liberee, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
  assert.equal(liberee.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(liberee.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(liberee.lireChemin('stripe_webhook_events/evt-1').status, 'processed');

  const doublon = creerFausseBase();
  poserCampagne(doublon, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(doublon, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCommandeFlash(doublon, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  doublon.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirAnnulation(doublon, { eventId: 'evt-1' });
  await recevoirAnnulation(doublon, { eventId: 'evt-1' });
  quotasInchanges(doublon, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
  assert.equal(doublon.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(
    doublon.historique.at(-1).some((operation) => (
      operation.path && operation.path.startsWith('flash_sale_campaigns/')
    )),
    false
  );

  const course = creerFausseBase();
  poserCampagne(course, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(course, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCommandeFlash(course, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  course.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await Promise.all([
    recevoirAnnulation(course, { eventId: 'evt-1' }),
    recevoirAnnulation(course, { eventId: 'evt-2' }),
  ]);
  quotasInchanges(course, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
  assert.equal(course.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(course.lireConflits() >= 1, true);

  const payee = creerFausseBase();
  poserCampagne(payee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(payee, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  payee.poser('commandes/cmd-1', {
    userId: 'client-1',
    statut: 'payée',
    paymentCreationAttempt: {
      attemptId: 'attempt-1',
      status: 'created',
      amountCents: 17800,
      paymentIntentId: 'pi_1',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
  });
  payee.poser('flash_sale_reservations/attempt-1', reservationSucces([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirAnnulation(payee, {});
  quotasInchanges(payee, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);
  assert.equal(payee.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(payee.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(payee.lireChemin('commandes/cmd-1').statut, 'payée');
  assert.equal(
    payee.lireChemin('stripe_webhook_events/evt-1').reason,
    'Annulation refusée : paiement déjà confirmé'
  );
});

test('une annulation confirmée laisse la commande payable et refuse une annulation tardive', async () => {
  const confirmee = creerFausseBase();
  poserCampagne(confirmee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(confirmee, { flashCampaignId: 'campagne-a' });
  confirmee.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirAnnulation(confirmee, {});
  assert.equal(confirmee.lireChemin('commandes/cmd-1').statut, 'en_attente');
  assert.equal(confirmee.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(confirmee.lireChemin('flash_sale_reservations/attempt-1').status, 'released');

  await recevoirAnnulation(confirmee, { eventId: 'evt-1' });
  assert.equal(confirmee.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(
    confirmee.historique.at(-1).some((operation) => operation.type !== 'read'),
    false
  );

  for (const statut of ['expédiée', 'expediee', 'livrée', 'livree', 'payee']) {
    const tardive = creerFausseBase();
    poserCampagne(tardive, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
    tardive.poser('commandes/cmd-1', {
      userId: 'client-1',
      statut,
      stripePaymentIntentId: 'pi_1',
      paymentCreationAttempt: {
        attemptId: 'attempt-1',
        status: 'created',
        amountCents: 17800,
        paymentIntentId: 'pi_1',
        flashCampaignId: 'campagne-a',
      },
    });
    tardive.poser('flash_sale_reservations/attempt-1', {
      uid: 'client-1',
      commandeId: 'cmd-1',
      attemptId: 'attempt-1',
      currency: 'eur',
      status: 'reserved',
      montantCents: 17800,
      campaignId: 'campagne-a',
      paymentIntentId: 'pi_1',
      lignes: [ligneVendue('101', '50ml', 9900)],
    });
    await recevoirAnnulation(tardive, {});
    assert.equal(tardive.lireChemin('commandes/cmd-1').statut, statut);
    assert.equal(tardive.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
    assert.equal(tardive.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
    assert.equal(
      tardive.lireChemin('stripe_webhook_events/evt-1').reason,
      'Annulation refusée : paiement déjà confirmé'
    );
  }
});

test('un événement rejected est réévalué seulement si la tentative actuelle correspond', async () => {
  const reparable = creerFausseBase();
  poserCampagne(reparable, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(reparable, { flashCampaignId: 'campagne-a' });
  reparable.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_1',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  reparable.poser('stripe_webhook_events/evt-1', {
    status: 'rejected',
    reason: 'Commande introuvable lors de l’annulation',
    createdAt: new Date(),
  });
  await recevoirAnnulation(reparable, {});
  assert.equal(reparable.lireChemin('commandes/cmd-1').statut, 'en_attente');
  assert.equal(reparable.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(reparable.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(reparable.lireChemin('stripe_webhook_events/evt-1').status, 'processed');

  const remplacee = creerFausseBase();
  poserCampagne(remplacee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  remplacee.poser('commandes/cmd-1', {
    userId: 'client-1',
    statut: 'en_attente',
    stripePaymentIntentId: 'pi_2',
    paymentCreationAttempt: {
      attemptId: 'attempt-2',
      status: 'created',
      amountCents: 17800,
      paymentIntentId: 'pi_2',
      flashCampaignId: 'campagne-a',
    },
  });
  remplacee.poser('flash_sale_reservations/attempt-2', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-2',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: 'pi_2',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  remplacee.poser('stripe_webhook_events/evt-ancien', {
    status: 'rejected',
    reason: 'Tentative incorrecte lors de l’annulation',
    attemptId: 'attempt-1',
    paymentIntentId: 'pi_1',
    createdAt: new Date(),
  });
  await recevoirAnnulation(remplacee, {
    eventId: 'evt-ancien',
    attemptId: 'attempt-1',
    paymentIntent: intentAnnulation('attempt-1'),
  });
  assert.equal(remplacee.lireChemin('commandes/cmd-1').paymentCreationAttempt.attemptId, 'attempt-2');
  assert.equal(remplacee.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(remplacee.lireChemin('flash_sale_reservations/attempt-2').status, 'reserved');
  assert.equal(remplacee.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(remplacee.lireChemin('stripe_webhook_events/evt-ancien').status, 'rejected');
});

function chargerAbsenceCreationStripe() {
  const source = fs.readFileSync(path.join(dossier, 'services/stripeService.js'), 'utf8');
  const debut = source.indexOf('function creationStripeDefinitivementAbsente');
  const fin = source.indexOf('function scenarioStripe');
  assert.ok(debut > 0 && fin > debut);
  return new Function(
    `${source.slice(debut, fin)}\nreturn creationStripeDefinitivementAbsente;`
  )();
}

function chargerEchecCreationStripe() {
  return creerServiceTransactionsPaiement({
    FieldValue: fieldValueTest,
    lirePaymentIntentStripe: async () => {
      throw new Error('lecture Stripe non utilisée dans ce test');
    },
    classerErreurLectureStripe: () => 'definitif',
    stripeSimule: false,
    estStatutPayable: () => false,
    normaliserGroupesReservation,
    deciderConsommationFlash,
    deciderLiberationFlash,
    preparerEtatProjection,
  }).transactionEchecCreationStripe;
}

const absenceCreationStripe = chargerAbsenceCreationStripe();
const traiterEchecCreationStripe = chargerEchecCreationStripe();

function erreurCreationStripe(type, code, statusCode, extra = {}) {
  return { type, code, statusCode, ...extra };
}

const erreurStripeDefinitive = erreurCreationStripe(
  'StripeInvalidRequestError',
  'parameter_invalid_integer',
  400
);

const GENERATION_TEST_PAIEMENT = 'a'.repeat(64);
const INCARNATION_TEST_PAIEMENT = 'b'.repeat(64);

function poserTentativeCreation(base, tentative) {
  base.poser('generations_actives/client-1', {
    etat: 'active',
    claimEcrit: true,
    generation: GENERATION_TEST_PAIEMENT,
    incarnation: INCARNATION_TEST_PAIEMENT,
  });
  base.poser('commandes/cmd-1', {
    userId: 'client-1',
    generationCompte: GENERATION_TEST_PAIEMENT,
    statut: 'en_attente',
    paymentCreationAttempt: {
      attemptId: 'attempt-1',
      status: 'creating',
      amountCents: 17800,
      generation: GENERATION_TEST_PAIEMENT,
      incarnation: INCARNATION_TEST_PAIEMENT,
      ...tentative,
    },
  });
}

function reservationCreation(groupes, extra = {}) {
  return {
    ...reservationMulti(groupes),
    attemptId: 'attempt-1',
    paymentIntentId: null,
    ...extra,
  };
}

async function recevoirEchecCreation(base, champs = {}) {
  const stripeError = champs.stripeError || erreurStripeDefinitive;
  return base.db.runTransaction((transaction) => traiterEchecCreationStripe({
    transaction,
    db: base.db,
    commandeRef: base.db.collection('commandes').doc('cmd-1'),
    attemptId: 'attempt-1',
    uid: 'client-1',
    stripeError,
    absenceProuvee: absenceCreationStripe(stripeError),
  }));
}

test('un échec Stripe définitif libère une réservation historique et une réservation à un groupe', async () => {
  const historique = creerFausseBase();
  poserCampagne(historique, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserTentativeCreation(historique, { flashCampaignId: 'campagne-a' });
  historique.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: null,
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirEchecCreation(historique, {});
  assert.equal(historique.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').groupes, undefined);
  assert.equal(historique.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'refused');
  operationsSansLectureApresEcriture(historique.historique.at(-1));

  const unGroupe = creerFausseBase();
  poserCampagne(unGroupe, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserTentativeCreation(unGroupe, { flashCampaignId: 'campagne-a' });
  unGroupe.poser('flash_sale_reservations/attempt-1', reservationCreation(
    [{ campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] }],
    {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    }
  ));
  await recevoirEchecCreation(unGroupe, {});
  assert.equal(unGroupe.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(unGroupe.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'refused');
  const ecritures = ecrituresFlash(unGroupe).filter((operation) => (
    operation.path === 'flash_sale_campaigns/campagne-a'
  ));
  assert.equal(ecritures.length, 1);
});

test('un échec Stripe définitif libère deux puis trois groupes', async () => {
  const deux = creerFausseBase();
  poserCampagne(deux, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(deux, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 2, 0));
  poserTentativeCreation(deux, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  deux.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900, 2)] },
  ]));
  await recevoirEchecCreation(deux, {});
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(deux.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(deux.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(deux.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'refused');
  const cheminsDeux = ecrituresFlash(deux)
    .filter((operation) => operation.path.startsWith('flash_sale_campaigns/'))
    .map((operation) => operation.path);
  assert.deepEqual(cheminsDeux, [
    'flash_sale_campaigns/campagne-a',
    'flash_sale_campaigns/campagne-b',
  ]);
  operationsSansLectureApresEcriture(deux.historique.at(-1));

  const trois = creerFausseBase();
  poserCampagne(trois, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(trois, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(trois, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 1, 0));
  poserTentativeCreation(trois, { flashCampaignIds: ['campagne-a', 'campagne-b', 'campagne-c'] });
  trois.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  await recevoirEchecCreation(trois, {});
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  const cheminsTrois = ecrituresFlash(trois)
    .filter((operation) => operation.path.startsWith('flash_sale_campaigns/'))
    .map((operation) => operation.path);
  assert.equal(cheminsTrois.length, 3);
  assert.equal(new Set(cheminsTrois).size, 3);
});

test('un échec Stripe refuse tout le plan si un groupe ne peut pas être libéré', async () => {
  const absente = creerFausseBase();
  poserCampagne(absente, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserTentativeCreation(absente, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  absente.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirEchecCreation(absente, {});
  quotasInchanges(absente, [['campagne-a', 1, 0]]);
  assert.equal(absente.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(absente.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');

  const invalide = creerFausseBase();
  poserCampagne(invalide, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserTentativeCreation(invalide, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  invalide.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await recevoirEchecCreation(invalide, {});
  quotasInchanges(invalide, [['campagne-a', 1, 0]]);
  assert.equal(invalide.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(invalide.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');

  const quota = creerFausseBase();
  poserCampagne(quota, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(quota, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(quota, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 0, 0));
  poserTentativeCreation(quota, { flashCampaignIds: ['campagne-a', 'campagne-b', 'campagne-c'] });
  quota.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  await recevoirEchecCreation(quota, {});
  quotasInchanges(quota, [['campagne-a', 1, 0], ['campagne-b', 1, 0], ['campagne-c', 0, 0]]);
  assert.equal(quota.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(quota.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');
  assert.equal(
    quota.lireChemin('commandes/cmd-1').paymentCreationAttempt.errorCode,
    'QUOTA_INSUFFISANT'
  );
});

test('un échec Stripe ambigu ou une réservation protégée ne libère aucun quota', async () => {
  const protections = [
    {
      nom: 'consumed',
      reservation: { status: 'consumed' },
      stripeError: erreurStripeDefinitive,
      statutReservation: 'consumed',
      statutTentative: 'uncertain',
    },
    {
      nom: 'released',
      reservation: { status: 'released' },
      stripeError: erreurStripeDefinitive,
      statutReservation: 'released',
      statutTentative: 'uncertain',
    },
    {
      nom: 'payment-intent',
      reservation: { paymentIntentId: 'pi_autre' },
      stripeError: erreurStripeDefinitive,
      statutReservation: 'reserved',
      statutTentative: 'uncertain',
    },
  ];
  for (const protection of protections) {
    const base = creerFausseBase();
    poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
    poserCampagne(base, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
    poserTentativeCreation(base, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
    base.poser('flash_sale_reservations/attempt-1', reservationCreation([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
      { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    ], protection.reservation));
    await recevoirEchecCreation(base, { stripeError: protection.stripeError });
    quotasInchanges(base, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);
    assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, protection.statutReservation);
    assert.equal(
      base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status,
      protection.statutTentative
    );
  }

  const ambigu = [
    erreurCreationStripe('StripeConnectionError', 'connection_error', undefined),
    erreurCreationStripe('StripeAPIError', 'api_error', 500),
    erreurCreationStripe('StripeIdempotencyError', 'idempotency_error', 400),
    erreurCreationStripe('StripeInvalidRequestError', 'parameter_invalid_integer', 400, {
      payment_intent: { id: 'pi_fantome' },
    }),
  ];
  for (const stripeError of ambigu) {
    assert.equal(absenceCreationStripe(stripeError), false);
    const base = creerFausseBase();
    poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
    poserTentativeCreation(base, { flashCampaignId: 'campagne-a' });
    base.poser('flash_sale_reservations/attempt-1', {
      uid: 'client-1',
      commandeId: 'cmd-1',
      attemptId: 'attempt-1',
      currency: 'eur',
      status: 'reserved',
      montantCents: 17800,
      campaignId: 'campagne-a',
      paymentIntentId: null,
      lignes: [ligneVendue('101', '50ml', 9900)],
    });
    await recevoirEchecCreation(base, { stripeError });
    quotasInchanges(base, [['campagne-a', 1, 0]]);
    assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
    assert.equal(base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');
  }

  const autreStatut = creerFausseBase();
  poserCampagne(autreStatut, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserTentativeCreation(autreStatut, { status: 'created', flashCampaignId: 'campagne-a' });
  autreStatut.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: null,
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirEchecCreation(autreStatut, {});
  quotasInchanges(autreStatut, [['campagne-a', 1, 0]]);
  assert.equal(autreStatut.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(autreStatut.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(
    autreStatut.historique.at(-1).some((operation) => operation.type === 'update'),
    false
  );
});

test('une nouvelle commande sans flash libère l’ancienne réservation multi-campagnes', async () => {
  const historique = creerFausseBase();
  const ligneHistorique = ligneCompteur('101', '50ml', 99, 5, 1, 0);
  poserCampagne(historique, 'campagne-a', ligneHistorique);
  historique.poser(
    'flash_sale_reservations/attempt-ancien',
    reservationAncienne('campagne-a', ligneHistorique)
  );
  const resultatHistorique = await appliquerReservationFlash(historique, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignId: 'campagne-a',
    },
  });
  assert.equal(resultatHistorique.ok, true);
  assert.equal(resultatHistorique.plan.liberer, true);
  assert.equal(resultatHistorique.plan.creer, false);
  assert.deepEqual(resultatHistorique.champsTentative, {});
  assert.equal(historique.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-ancien').status, 'released');
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);

  const unGroupe = creerFausseBase();
  poserCampagne(unGroupe, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  unGroupe.poser('flash_sale_reservations/attempt-ancien', {
    ...reservationMulti([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    ]),
    campaignId: 'campagne-a',
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  const resultatUnGroupe = await appliquerReservationFlash(unGroupe, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignId: 'campagne-a',
    },
  });
  assert.equal(resultatUnGroupe.ok, true);
  assert.equal(resultatUnGroupe.plan.liberer, true);
  assert.equal(unGroupe.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-ancien').status, 'released');
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-nouveau'), undefined);

  const trois = creerFausseBase();
  poserCampagne(trois, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(trois, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(trois, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 1, 0));
  trois.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  const resultatTrois = await appliquerReservationFlash(trois, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignIds: ['campagne-c', 'campagne-a', 'campagne-b'],
    },
  });
  assert.equal(resultatTrois.ok, true);
  assert.equal(resultatTrois.plan.creer, false);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_campaigns/campagne-c').produitsDetail[0].quantiteReservee, 0);
  assert.equal(trois.lireChemin('flash_sale_reservations/attempt-ancien').status, 'released');
  const chemins = ecrituresFlash(trois)
    .filter((operation) => operation.path.startsWith('flash_sale_campaigns/'))
    .map((operation) => operation.path);
  assert.equal(chemins.length, 3);
  assert.equal(new Set(chemins).size, 3);
  operationsSansLectureApresEcriture(trois.historique.at(-1));
});

test('une commande sans flash ne libère pas une ancienne réservation protégée ou incomplète', async () => {
  const consommee = creerFausseBase();
  poserCampagne(consommee, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 1));
  poserCampagne(consommee, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 1));
  consommee.poser('flash_sale_reservations/attempt-ancien', {
    ...reservationMulti([
      { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
      { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    ], 'consumed'),
  });
  const resultatConsommee = await appliquerReservationFlash(consommee, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
  });
  assert.equal(resultatConsommee.ok, false);
  assert.equal(resultatConsommee.error, 'RESERVATION_DEJA_CONSOMMEE');
  quotasInchanges(consommee, [['campagne-a', 0, 1], ['campagne-b', 0, 1]]);
  assert.equal(consommee.lireChemin('flash_sale_reservations/attempt-ancien').status, 'consumed');

  const nonAnnule = creerFausseBase();
  poserCampagne(nonAnnule, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(nonAnnule, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  nonAnnule.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  const resultatNonAnnule = await appliquerReservationFlash(nonAnnule, {
    annulationConfirmee: false,
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'created',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
  });
  assert.equal(resultatNonAnnule.ok, false);
  assert.equal(resultatNonAnnule.error, 'ANCIENNE_RESERVATION_A_VERIFIER');
  quotasInchanges(nonAnnule, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);
  assert.equal(nonAnnule.lireChemin('flash_sale_reservations/attempt-ancien').status, 'reserved');

  const incertaine = creerFausseBase();
  poserCampagne(incertaine, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(incertaine, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  incertaine.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  const resultatIncertaine = await appliquerReservationFlash(incertaine, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'uncertain',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
  });
  assert.equal(resultatIncertaine.ok, false);
  assert.equal(resultatIncertaine.error, 'TENTATIVE_PAIEMENT_A_VERIFIER');
  quotasInchanges(incertaine, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);

  const absente = creerFausseBase();
  poserCampagne(absente, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  absente.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  const resultatAbsente = await appliquerReservationFlash(absente, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignIds: ['campagne-a', 'campagne-b'],
    },
  });
  assert.equal(resultatAbsente.ok, false);
  assert.equal(resultatAbsente.error, 'CAMPAGNE_NON_PAYABLE');
  quotasInchanges(absente, [['campagne-a', 1, 0]]);
  assert.equal(absente.lireChemin('flash_sale_reservations/attempt-ancien').status, 'reserved');

  const quota = creerFausseBase();
  poserCampagne(quota, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(quota, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(quota, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 0, 0));
  quota.poser('flash_sale_reservations/attempt-ancien', reservationMulti([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  const resultatQuota = await appliquerReservationFlash(quota, {
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: {
      attemptId: 'attempt-ancien',
      status: 'canceled',
      flashCampaignIds: ['campagne-a', 'campagne-b', 'campagne-c'],
    },
  });
  assert.equal(resultatQuota.ok, false);
  assert.equal(resultatQuota.error, 'QUOTA_INSUFFISANT');
  quotasInchanges(quota, [['campagne-a', 1, 0], ['campagne-b', 1, 0], ['campagne-c', 0, 0]]);
  assert.equal(quota.lireChemin('flash_sale_reservations/attempt-ancien').status, 'reserved');
  assert.equal(ecrituresFlash(quota).length, 0);
});

function chargerFinalisationPaiement() {
  return creerServiceTransactionsPaiement({
    FieldValue: { delete() { return null; } },
    lirePaymentIntentStripe: async () => {
      throw new Error('lecture Stripe non utilisée dans ce test');
    },
    classerErreurLectureStripe: () => 'definitif',
    stripeSimule: false,
    estStatutPayable: () => false,
    normaliserGroupesReservation,
    deciderConsommationFlash,
    deciderLiberationFlash,
    preparerEtatProjection,
  }).transactionFinaliserCreationPaymentIntent;
}

const traiterFinalisationPaiement = chargerFinalisationPaiement();

async function recevoirFinalisation(base) {
  return base.db.runTransaction((transaction) => traiterFinalisationPaiement({
    transaction,
    db: base.db,
    commandeRef: base.db.collection('commandes').doc('cmd-1'),
    attemptId: 'attempt-1',
    paymentIntent: { id: 'pi_1' },
    uid: 'client-1',
    generation: GENERATION_TEST_PAIEMENT,
    incarnation: INCARNATION_TEST_PAIEMENT,
    codePromoNormalise: '',
    montantCents: 17800,
    detailFacturation: [],
    reductionPromo: 0,
  }));
}

function aucuneEcriture(base) {
  assert.equal(
    base.historique.at(-1).some((operation) => (
      operation.type === 'update' || operation.type === 'create' || operation.type === 'set'
    )),
    false
  );
}

test('la finalisation associe le PaymentIntent sans modifier les quotas', async () => {
  const historique = creerFausseBase();
  poserCampagne(historique, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserTentativeCreation(historique, { flashCampaignId: 'campagne-a' });
  historique.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: null,
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  const resultatHistorique = await recevoirFinalisation(historique);
  assert.equal(resultatHistorique.ok, true);
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId, 'pi_1');
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(historique.lireChemin('flash_sale_reservations/attempt-1').groupes, undefined);
  quotasInchanges(historique, [['campagne-a', 1, 0]]);
  assert.equal(historique.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'created');
  assert.equal(historique.lireChemin('commandes/cmd-1').stripePaymentIntentId, 'pi_1');
  operationsSansLectureApresEcriture(historique.historique.at(-1));

  const unGroupe = creerFausseBase();
  poserCampagne(unGroupe, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 2, 0));
  poserTentativeCreation(unGroupe, { flashCampaignId: 'campagne-a' });
  unGroupe.poser('flash_sale_reservations/attempt-1', reservationCreation(
    [{ campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] }],
    {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    }
  ));
  await recevoirFinalisation(unGroupe);
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId, 'pi_1');
  assert.equal(unGroupe.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  quotasInchanges(unGroupe, [['campagne-a', 2, 0]]);

  const deux = creerFausseBase();
  poserCampagne(deux, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(deux, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 2, 0));
  poserTentativeCreation(deux, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  deux.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900, 2)] },
  ]));
  await recevoirFinalisation(deux);
  assert.equal(deux.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId, 'pi_1');
  assert.equal(deux.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  quotasInchanges(deux, [['campagne-a', 1, 0], ['campagne-b', 2, 0]]);
  assert.equal(
    ecrituresFlash(deux).some((operation) => operation.path.startsWith('flash_sale_campaigns/')),
    false
  );

  const trois = creerFausseBase();
  poserCampagne(trois, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(trois, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserCampagne(trois, 'campagne-c', ligneCompteur('103', '100ml', 109, 5, 3, 0));
  poserTentativeCreation(trois, { flashCampaignIds: ['campagne-c', 'campagne-a', 'campagne-b'] });
  trois.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
    { campaignId: 'campagne-c', lignes: [ligneVendue('103', '100ml', 10900)] },
  ]));
  await recevoirFinalisation(trois);
  assert.equal(trois.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId, 'pi_1');
  quotasInchanges(trois, [['campagne-a', 1, 0], ['campagne-b', 1, 0], ['campagne-c', 3, 0]]);
  assert.equal(trois.lireChemin('commandes/cmd-1').paymentCreationAttempt.paymentIntentId, 'pi_1');
  operationsSansLectureApresEcriture(trois.historique.at(-1));
});

test('la finalisation refuse une réservation multi-campagnes incohérente sans écriture', async () => {
  const cas = [
    {
      nom: 'absente',
      poserReservation: false,
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
    },
    {
      nom: 'malformed',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { lignes: [ligneVendue('102', '30ml', 7900)] },
      ]),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
    },
    {
      nom: 'ids',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ]),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-x'] },
    },
    {
      nom: 'consumed',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ], { status: 'consumed' }),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
      statut: 'consumed',
    },
    {
      nom: 'released',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ], { status: 'released' }),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
      statut: 'released',
    },
    {
      nom: 'autre-intent',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ], { paymentIntentId: 'pi_autre' }),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
    },
    {
      nom: 'uid',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ], { uid: 'autre-client' }),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
    },
    {
      nom: 'commande',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ], { commandeId: 'cmd-autre' }),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
    },
    {
      nom: 'attempt',
      reservation: reservationCreation([
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ], { attemptId: 'attempt-autre' }),
      tentative: { flashCampaignIds: ['campagne-a', 'campagne-b'] },
    },
  ];

  for (const casCourant of cas) {
    const base = creerFausseBase();
    poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
    poserCampagne(base, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 2, 0));
    poserTentativeCreation(base, casCourant.tentative);
    if (casCourant.poserReservation !== false) {
      base.poser('flash_sale_reservations/attempt-1', casCourant.reservation);
    }
    const resultat = await recevoirFinalisation(base);
    assert.equal(resultat.ok, false, casCourant.nom);
    quotasInchanges(base, [['campagne-a', 1, 0], ['campagne-b', 2, 0]]);
    assert.equal(base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'creating', casCourant.nom);
    assert.equal(base.lireChemin('commandes/cmd-1').stripePaymentIntentId, undefined, casCourant.nom);
    if (casCourant.poserReservation !== false) {
      assert.equal(
        base.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId,
        casCourant.nom === 'autre-intent' ? 'pi_autre' : null,
        casCourant.nom
      );
      if (casCourant.statut) {
        assert.equal(
          base.lireChemin('flash_sale_reservations/attempt-1').status,
          casCourant.statut,
          casCourant.nom
        );
      }
    }
    aucuneEcriture(base);
  }

  const course = creerFausseBase();
  poserCampagne(course, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCampagne(course, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 1, 0));
  poserTentativeCreation(course, { flashCampaignIds: ['campagne-a', 'campagne-b'] });
  course.poser('flash_sale_reservations/attempt-1', reservationCreation([
    { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
    { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
  ]));
  await Promise.all([recevoirFinalisation(course), recevoirFinalisation(course)]);
  quotasInchanges(course, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);
  assert.equal(course.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId, 'pi_1');
  assert.equal(course.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(course.lireConflits() >= 1, true);
});

function chargerRecalculMontant() {
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const debut = source.indexOf('function erreurMontant');
  const fin = source.indexOf('function refusFlashTransaction');
  assert.ok(debut > 0 && fin > debut);
  return new Function(
    'db',
    'PRODUCT_BY_ID',
    'prixParContenance',
    'articleRevendiqueFlash',
    'verifierCampagnePayable',
    'trouverLigneCampagne',
    'centimesPrixFlash',
    `${source.slice(debut, fin)}\nreturn recalculerMontantCommande;`
  );
}

const produitsRecalcul = new Map([
  ['101', { nom: 'DUBAI OUD ROYAL' }],
  ['102', { nom: 'MIDNIGHT OUD NOIR' }],
  ['1002', { nom: 'YARA PINK MINI' }],
]);

function recalculerSur(base, commande) {
  const recalculer = chargerRecalculMontant()(
    base.db,
    produitsRecalcul,
    prixParContenance,
    articleRevendiqueFlash,
    verifierCampagnePayable,
    trouverLigneCampagne,
    centimesPrixFlash
  );
  return recalculer(commande);
}

function poserCampagneOuverte(base, campaignId, ligne) {
  base.poser(`flash_sale_campaigns/${campaignId}`, {
    ...campagnePayable(campaignId, ligne),
    endTimestamp: Date.now() + 3_600_000,
  });
}

function articleFlash(productId, contenance, campaignId, prixFlash) {
  return {
    productId,
    contenance,
    quantite: 1,
    estVenteFlash: true,
    campaignId,
    prixFlash,
  };
}

async function reserverMontantCalcule(base, flash, montantCents) {
  return base.db.runTransaction(async (transaction) => {
    const lecture = await reservationFlashTransaction.lireReservationFlash({
      transaction,
      db: base.db,
      recalcul: { flash, montantCents },
      previousAttempt: null,
      attemptId: 'attempt-1',
      annulationConfirmee: false,
      paymentIntentAnnuleId: null,
      uid: 'client-1',
      commandeId: 'cmd-1',
      maintenantMs: Date.now(),
    });
    if (!lecture.ok) return lecture;
    reservationFlashTransaction.ecrireReservationFlash({
      transaction,
      db: base.db,
      planLecture: lecture,
      maintenant: new Date(),
      paymentIntentAnnuleId: null,
      uid: 'client-1',
      commandeId: 'cmd-1',
      attemptId: 'attempt-1',
      montantCents,
    });
    return lecture;
  });
}

async function finaliserMontant(base, montantCents) {
  return base.db.runTransaction((transaction) => traiterFinalisationPaiement({
    transaction,
    db: base.db,
    commandeRef: base.db.collection('commandes').doc('cmd-1'),
    attemptId: 'attempt-1',
    paymentIntent: { id: 'pi_1' },
    uid: 'client-1',
    generation: GENERATION_TEST_PAIEMENT,
    incarnation: INCARNATION_TEST_PAIEMENT,
    codePromoNormalise: '',
    montantCents,
    detailFacturation: [],
    reductionPromo: 0,
  }));
}

test('la reprise d’un paiement reconnaît une réservation à plusieurs groupes', () => {
  const identite = {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 16800,
    paymentIntentId: 'pi_1',
  };
  const lignesA = [ligneVendue('101', '50ml', 7900)];
  const lignesB = [ligneVendue('102', '50ml', 8900)];
  const historique = {
    ...identite,
    campaignId: 'campagne-a',
    lignes: lignesA,
  };
  assert.equal(reservationCompatibleAvecPaiement(historique, {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    montantCents: 16800,
    paymentIntentId: 'pi_1',
    campaignId: 'campagne-a',
    lignes: lignesA,
  }), true);
  assert.equal(reservationCompatibleAvecPaiement(historique, {
    ...historique,
    campaignId: 'campagne-b',
  }), false);

  const reservation = {
    ...identite,
    groupes: [
      { campaignId: 'campagne-b', lignes: lignesB },
      { campaignId: 'campagne-a', lignes: lignesA },
    ],
  };
  assert.equal(reservationCompatibleAvecPaiement(reservation, {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    montantCents: 16800,
    paymentIntentId: 'pi_1',
    groupes: [
      { campaignId: 'campagne-a', lignes: lignesA },
      { campaignId: 'campagne-b', lignes: lignesB },
    ],
  }), true);
  assert.equal(reservationCompatibleAvecPaiement({
    ...reservation,
    status: 'consumed',
  }, {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    montantCents: 16800,
    paymentIntentId: 'pi_1',
    groupes: reservation.groupes,
  }), false);
});

test('le mode test isolé réserve deux campagnes sur un seul paiement', async () => {
  const precedent = process.env.MISSODORA_ENV;
  const ligneA = ligneCompteur('101', '50ml', 79, 5, 0, 0);
  const ligneB = ligneCompteur('102', '50ml', 89, 5, 0, 0);
  const commande = {
    articles: [
      { productId: '1002', contenance: '50ml', quantite: 1, estVenteFlash: false },
      articleFlash('101', '50ml', 'campagne-a', 79),
      articleFlash('102', '50ml', 'campagne-b', 89),
    ],
  };

  try {
    process.env.MISSODORA_ENV = 'production';
    const production = creerFausseBase();
    poserCampagneOuverte(production, 'campagne-a', ligneA);
    poserCampagneOuverte(production, 'campagne-b', ligneB);
    const resultatProduction = await recalculerSur(production, commande);
    assert.equal(Object.prototype.hasOwnProperty.call(resultatProduction.flash, 'campaignId'), false);
    assert.deepEqual(
      resultatProduction.flash.groupes.map((groupe) => groupe.campaignId),
      ['campagne-a', 'campagne-b']
    );
    assert.equal(resultatProduction.montantCents, 17100);
    quotasInchanges(production, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
    await assert.rejects(
      () => recalculerSur(production, {
        articles: [{
          productId: '101',
          contenance: '50ml',
          quantite: 1,
          estVenteFlash: true,
        }],
      }),
      (error) => error.code === 'CAMPAGNE_FLASH_REQUISE' && error.status === 400
    );
    quotasInchanges(production, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);

    process.env.MISSODORA_ENV = 'test';
    const unique = creerFausseBase();
    poserCampagneOuverte(unique, 'campagne-a', ligneA);
    const resultatUnique = await recalculerSur(unique, {
      articles: [articleFlash('101', '50ml', 'campagne-a', 79)],
    });
    assert.equal(resultatUnique.flash.campaignId, 'campagne-a');
    assert.equal(Object.prototype.hasOwnProperty.call(resultatUnique.flash, 'groupes'), false);
    assert.equal(resultatUnique.flash.lignes[0].prixFlashCents, 7900);

    const normal = creerFausseBase();
    const resultatNormal = await recalculerSur(normal, {
      articles: [{ productId: '1002', contenance: '50ml', quantite: 1 }],
    });
    assert.equal(resultatNormal.flash, null);
    assert.equal(resultatNormal.montantCents, 300);

    const base = creerFausseBase();
    poserCampagneOuverte(base, 'campagne-a', ligneA);
    poserCampagneOuverte(base, 'campagne-b', ligneB);
    const recalcul = await recalculerSur(base, commande);
    assert.equal(Object.prototype.hasOwnProperty.call(recalcul.flash, 'campaignId'), false);
    assert.deepEqual(recalcul.flash.groupes.map((groupe) => groupe.campaignId), ['campagne-a', 'campagne-b']);
    assert.deepEqual(recalcul.flash.groupes[0].lignes, [ligneVendue('101', '50ml', 7900)]);
    assert.deepEqual(recalcul.flash.groupes[1].lignes, [ligneVendue('102', '50ml', 8900)]);
    assert.equal(recalcul.montantCents, 17100);
    assert.equal(recalcul.detail.filter((ligne) => ligne.source === 'flash').length, 2);
    assert.equal(recalcul.detail.filter((ligne) => ligne.source === 'normal').length, 1);

    const lecture = await reserverMontantCalcule(base, recalcul.flash, recalcul.montantCents);
    assert.equal(lecture.ok, true);
    assert.deepEqual(lecture.champsTentative.flashCampaignIds, ['campagne-a', 'campagne-b']);
    assert.equal(lecture.champsTentative.flashCampaignId, undefined);
    const reservation = base.lireChemin('flash_sale_reservations/attempt-1');
    assert.equal(reservation.paymentIntentId, null);
    assert.equal(reservation.montantCents, 17100);
    assert.equal(reservation.campaignId, undefined);
    quotasInchanges(base, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);
    operationsSansLectureApresEcriture(base.historique.at(-1));

    poserTentativeCreation(base, {
      flashCampaignIds: lecture.champsTentative.flashCampaignIds,
      amountCents: recalcul.montantCents,
    });
    const finalisation = await finaliserMontant(base, recalcul.montantCents);
    assert.equal(finalisation.ok, true);
    assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').paymentIntentId, 'pi_1');
    assert.equal(base.lireChemin('commandes/cmd-1').stripePaymentIntentId, 'pi_1');
    quotasInchanges(base, [['campagne-a', 1, 0], ['campagne-b', 1, 0]]);
    operationsSansLectureApresEcriture(base.historique.at(-1));

    await recevoirSucces(base, { montant: recalcul.montantCents });
    await recevoirSucces(base, { montant: recalcul.montantCents });
    assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
    assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
    assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteReservee, 0);
    assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').produitsDetail[0].quantiteConsommee, 1);
    assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
    assert.equal(base.lireChemin('commandes/cmd-1').statut, 'payée');
    assert.equal(base.lireChemin('stripe_webhook_events/evt-1').status, 'processed');
    operationsSansLectureApresEcriture(base.historique.at(-1));

    const annulation = creerFausseBase();
    poserCampagneOuverte(annulation, 'campagne-a', ligneA);
    poserCampagneOuverte(annulation, 'campagne-b', ligneB);
    const lectureAnnulation = await reserverMontantCalcule(
      annulation,
      recalcul.flash,
      recalcul.montantCents
    );
    assert.equal(lectureAnnulation.ok, true);
    poserTentativeCreation(annulation, {
      flashCampaignIds: ['campagne-a', 'campagne-b'],
      amountCents: recalcul.montantCents,
    });
    await finaliserMontant(annulation, recalcul.montantCents);
    await recevoirAnnulation(annulation, { montant: recalcul.montantCents });
    await recevoirAnnulation(annulation, { montant: recalcul.montantCents });
    quotasInchanges(annulation, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
    assert.equal(annulation.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
    operationsSansLectureApresEcriture(annulation.historique.at(-1));

    const echec = creerFausseBase();
    poserCampagneOuverte(echec, 'campagne-a', ligneA);
    poserCampagneOuverte(echec, 'campagne-b', ligneB);
    const lectureEchec = await reserverMontantCalcule(echec, recalcul.flash, recalcul.montantCents);
    assert.equal(lectureEchec.ok, true);
    poserTentativeCreation(echec, {
      flashCampaignIds: ['campagne-a', 'campagne-b'],
      amountCents: recalcul.montantCents,
    });
    await recevoirEchecCreation(echec, {});
    quotasInchanges(echec, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
    assert.equal(echec.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
    assert.equal(echec.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'refused');
    operationsSansLectureApresEcriture(echec.historique.at(-1));

    const incoherente = creerFausseBase();
    poserCampagneOuverte(incoherente, 'campagne-a', ligneA);
    poserCampagneOuverte(incoherente, 'campagne-b', ligneCompteur('102', '30ml', 49, 5, 0, 0));
    await assert.rejects(
      () => recalculerSur(incoherente, commande),
      (error) => error.code === 'LIGNE_FLASH_ABSENTE'
    );
    quotasInchanges(incoherente, [['campagne-a', 0, 0], ['campagne-b', 0, 0]]);
  } finally {
    if (precedent === undefined) delete process.env.MISSODORA_ENV;
    else process.env.MISSODORA_ENV = precedent;
  }
});

function misesAJourCampagnes(base) {
  return base.historique.at(-1)
    .filter((operation) => (
      operation.type === 'update'
      && String(operation.path || '').startsWith('flash_sale_campaigns/')
    ))
    .map((operation) => operation.path)
    .sort();
}

function interdireReseau() {
  const http = require('node:http');
  const https = require('node:https');
  const originaux = {
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    fetch: globalThis.fetch,
  };
  const interdire = () => {
    throw new Error('RESEAU_INTERDIT');
  };
  http.request = interdire;
  http.get = interdire;
  https.request = interdire;
  https.get = interdire;
  globalThis.fetch = interdire;
  return () => {
    http.request = originaux.httpRequest;
    http.get = originaux.httpGet;
    https.request = originaux.httpsRequest;
    https.get = originaux.httpsGet;
    globalThis.fetch = originaux.fetch;
  };
}

async function preparerDeuxCampagnesProduction(idA, idB) {
  const base = creerFausseBase();
  poserCampagneOuverte(base, idA, ligneCompteur('101', '50ml', 79, 5, 0, 0));
  poserCampagneOuverte(base, idB, ligneCompteur('102', '50ml', 89, 5, 0, 0));
  const recalcul = await recalculerSur(base, {
    articles: [
      articleFlash('101', '50ml', idA, 79),
      articleFlash('102', '50ml', idB, 89),
    ],
  });
  assert.equal(process.env.MISSODORA_ENV, 'production');
  assert.equal(Object.prototype.hasOwnProperty.call(recalcul.flash, 'campaignId'), false);
  assert.deepEqual(recalcul.flash.groupes.map((groupe) => groupe.campaignId), [idA, idB]);
  assert.equal(recalcul.montantCents, 16800);
  const lecture = await reserverMontantCalcule(base, recalcul.flash, recalcul.montantCents);
  assert.equal(lecture.ok, true);
  assert.deepEqual(lecture.champsTentative.flashCampaignIds, [idA, idB]);
  assert.equal(lecture.champsTentative.flashCampaignId, undefined);
  const reservation = base.lireChemin('flash_sale_reservations/attempt-1');
  assert.equal(reservation.status, 'reserved');
  assert.equal(reservation.campaignId, undefined);
  assert.equal(reservation.groupes.length, 2);
  quotasInchanges(base, [[idA, 1, 0], [idB, 1, 0]]);
  assert.deepEqual(
    misesAJourCampagnes(base),
    [`flash_sale_campaigns/${idA}`, `flash_sale_campaigns/${idB}`].sort()
  );
  operationsSansLectureApresEcriture(base.historique.at(-1));
  return { base, recalcul };
}

test('deux campagnes parcourent le paiement complet lorsque MISSODORA_ENV vaut production', async () => {
  const precedent = process.env.MISSODORA_ENV;
  const retablirReseau = interdireReseau();
  process.env.MISSODORA_ENV = 'production';
  try {
    assert.equal(absenceCreationStripe(erreurStripeDefinitive), true);
    assert.equal(
      absenceCreationStripe(erreurCreationStripe('StripeConnectionError', 'connection_error', undefined)),
      false
    );

    const succes = await preparerDeuxCampagnesProduction('prod-succes-a', 'prod-succes-b');
    poserTentativeCreation(succes.base, {
      flashCampaignIds: ['prod-succes-a', 'prod-succes-b'],
      amountCents: succes.recalcul.montantCents,
    });
    const finalisation = await finaliserMontant(succes.base, succes.recalcul.montantCents);
    assert.equal(finalisation.ok, true);
    await recevoirSucces(succes.base, { montant: succes.recalcul.montantCents, eventId: 'evt-prod-succes' });
    quotasInchanges(succes.base, [['prod-succes-a', 0, 1], ['prod-succes-b', 0, 1]]);
    assert.deepEqual(
      misesAJourCampagnes(succes.base),
      ['flash_sale_campaigns/prod-succes-a', 'flash_sale_campaigns/prod-succes-b']
    );
    assert.equal(succes.base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
    assert.equal(succes.base.lireChemin('commandes/cmd-1').statut, 'payée');
    assert.equal(succes.base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'succeeded');
    assert.equal(succes.base.lireChemin('stripe_webhook_events/evt-prod-succes').status, 'processed');
    await recevoirSucces(succes.base, { montant: succes.recalcul.montantCents, eventId: 'evt-prod-succes' });
    await recevoirSucces(succes.base, { montant: succes.recalcul.montantCents, eventId: 'evt-prod-succes-2' });
    quotasInchanges(succes.base, [['prod-succes-a', 0, 1], ['prod-succes-b', 0, 1]]);
    assert.equal(succes.base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
    assert.equal(succes.base.lireChemin('stripe_webhook_events/evt-prod-succes-2').status, 'already_paid');

    const annulation = await preparerDeuxCampagnesProduction('prod-annule-a', 'prod-annule-b');
    poserTentativeCreation(annulation.base, {
      flashCampaignIds: ['prod-annule-a', 'prod-annule-b'],
      amountCents: annulation.recalcul.montantCents,
    });
    assert.equal((await finaliserMontant(annulation.base, annulation.recalcul.montantCents)).ok, true);
    await recevoirAnnulation(annulation.base, {
      montant: annulation.recalcul.montantCents,
      eventId: 'evt-prod-annule',
    });
    quotasInchanges(annulation.base, [['prod-annule-a', 0, 0], ['prod-annule-b', 0, 0]]);
    assert.deepEqual(
      misesAJourCampagnes(annulation.base),
      ['flash_sale_campaigns/prod-annule-a', 'flash_sale_campaigns/prod-annule-b']
    );
    assert.equal(annulation.base.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
    assert.equal(annulation.base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
    await recevoirAnnulation(annulation.base, {
      montant: annulation.recalcul.montantCents,
      eventId: 'evt-prod-annule',
    });
    await recevoirAnnulation(annulation.base, {
      montant: annulation.recalcul.montantCents,
      eventId: 'evt-prod-annule-2',
    });
    quotasInchanges(annulation.base, [['prod-annule-a', 0, 0], ['prod-annule-b', 0, 0]]);
    assert.equal(annulation.base.lireChemin('flash_sale_reservations/attempt-1').status, 'released');

    const echec = await preparerDeuxCampagnesProduction('prod-echec-a', 'prod-echec-b');
    poserTentativeCreation(echec.base, {
      flashCampaignIds: ['prod-echec-a', 'prod-echec-b'],
      amountCents: echec.recalcul.montantCents,
    });
    await recevoirEchecCreation(echec.base, { stripeError: erreurStripeDefinitive });
    quotasInchanges(echec.base, [['prod-echec-a', 0, 0], ['prod-echec-b', 0, 0]]);
    assert.deepEqual(
      misesAJourCampagnes(echec.base),
      ['flash_sale_campaigns/prod-echec-a', 'flash_sale_campaigns/prod-echec-b']
    );
    assert.equal(echec.base.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
    assert.equal(echec.base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'refused');

    const incertain = await preparerDeuxCampagnesProduction('prod-incertain-a', 'prod-incertain-b');
    poserTentativeCreation(incertain.base, {
      flashCampaignIds: ['prod-incertain-a', 'prod-incertain-b'],
      amountCents: incertain.recalcul.montantCents,
    });
    await recevoirEchecCreation(incertain.base, {
      stripeError: erreurCreationStripe('StripeConnectionError', 'connection_error', undefined),
    });
    quotasInchanges(incertain.base, [['prod-incertain-a', 1, 0], ['prod-incertain-b', 1, 0]]);
    assert.equal(incertain.base.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
    assert.equal(incertain.base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');
  } finally {
    retablirReseau();
    if (precedent === undefined) delete process.env.MISSODORA_ENV;
    else process.env.MISSODORA_ENV = precedent;
  }
});

function poserCampagneFuture(base, campaignId, ligne, champs = {}) {
  base.poser(`flash_sale_campaigns/${campaignId}`, {
    ...campagnePayable(campaignId, ligne),
    endTimestamp: Date.now() + 3_600_000,
    ...champs,
  });
}

function reservationHistorique(campaignId, attemptId, paymentIntentId) {
  return {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId,
    campaignId,
    status: 'reserved',
    paymentIntentId,
    currency: 'eur',
    montantCents: 17800,
    lignes: [ligneVendue('101', '50ml', 9900)],
  };
}

function updatesCampagne(base, campaignId) {
  return base.historique.at(-1).filter((operation) => (
    operation.type === 'update'
    && operation.path === `flash_sale_campaigns/${campaignId}`
  ));
}

test('une réservation qui épuise le quota clôture la campagne dans la même transaction', async () => {
  const base = creerFausseBase();
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0));
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(campagne.stockLeft, undefined);
  assert.equal(updatesCampagne(base, 'campagne-a').length, 1);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau').status, 'reserved');
  operationsSansLectureApresEcriture(base.historique.at(-1));
});

test('une libération avant la fin rouvre la campagne', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
  });
  base.poser(
    'flash_sale_reservations/attempt-ancien',
    reservationHistorique('campagne-a', 'attempt-ancien', 'pi_ancien')
  );
  const resultat = await appliquerReservationFlash(base, {
    flash: null,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION - 5_000);
  assert.equal(campagne.saleReopenedAt.getTime(), INSTANT_RESERVATION);
  assert.ok(campagne.saleReopenedAt.getTime() > campagne.saleClosedAt.getTime());
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-ancien').status, 'released');
});

test('une libération après expiration ne rouvre jamais la campagne', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    endTimestamp: INSTANT_RESERVATION - 1,
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
  });
  base.poser(
    'flash_sale_reservations/attempt-ancien',
    reservationHistorique('campagne-a', 'attempt-ancien', 'pi_ancien')
  );
  const resultat = await appliquerReservationFlash(base, {
    flash: null,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(campagne.saleCloseReason, 'expired');
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(campagneVendable(campagne, INSTANT_RESERVATION), false);
});

test('un nouvel épuisement après réouverture enregistre une clôture postérieure', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0)),
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
    saleReopenedAt: new Date(INSTANT_RESERVATION - 1_000),
  });
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.equal(campagne.saleReopenedAt.getTime(), INSTANT_RESERVATION - 1_000);
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.ok(campagne.saleClosedAt.getTime() > campagne.saleReopenedAt.getTime());
});

test('les dates de clôture et de réouverture restent strictement croissantes', async () => {
  const base = creerFausseBase();
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0));
  assert.equal((await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  })).ok, true);

  assert.equal((await appliquerReservationFlash(base, {
    flash: null,
    annulationConfirmee: true,
    previousAttempt: { attemptId: 'attempt-nouveau', flashCampaignId: 'campagne-a' },
  })).ok, true);
  const rouverte = base.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(rouverte.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(rouverte.saleReopenedAt.getTime(), INSTANT_RESERVATION + 1);

  assert.equal((await appliquerReservationFlash(base, {
    attemptId: 'attempt-suivant',
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  })).ok, true);
  const refermee = base.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(refermee.saleReopenedAt.getTime(), INSTANT_RESERVATION + 1);
  assert.equal(refermee.saleClosedAt.getTime(), INSTANT_RESERVATION + 2);
  assert.ok(refermee.saleClosedAt.getTime() > refermee.saleReopenedAt.getTime());
  assert.ok(refermee.saleReopenedAt.getTime() > INSTANT_RESERVATION);
  assert.equal(refermee.produitsDetail[0].quantiteReservee, 1);
});

test('une campagne clôturée pour quota refuse une nouvelle réservation', async () => {
  const fermee = creerFausseBase();
  fermee.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 2, 0, 0)),
    saleClosedAt: new Date(INSTANT_RESERVATION - 1_000),
    saleCloseReason: 'quota',
  });
  const refus = await appliquerReservationFlash(fermee, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const campagne = fermee.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(refus.ok, false);
  assert.equal(refus.error, 'CAMPAGNE_EPUISEE');
  assert.equal(ecrituresFlash(fermee).length, 0);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION - 1_000);
  assert.equal(campagne.saleReopenedAt, undefined);

  const epuisee = creerFausseBase();
  epuisee.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    saleClosedAt: new Date(INSTANT_RESERVATION - 1_000),
    saleCloseReason: 'quota',
  });
  const refusEpuise = await appliquerReservationFlash(epuisee, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  assert.equal(refusEpuise.ok, false);
  assert.equal(refusEpuise.error, 'CAMPAGNE_EPUISEE');
  assert.equal(ecrituresFlash(epuisee).length, 0);
  assert.equal(
    epuisee.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee,
    1
  );
});

test('une réservation est autorisée après une réouverture valable', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 2, 0, 0)),
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
    saleReopenedAt: new Date(INSTANT_RESERVATION - 1_000),
  });
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION - 5_000);
  assert.equal(campagne.saleReopenedAt.getTime(), INSTANT_RESERVATION - 1_000);
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau').status, 'reserved');
});

test('une réservation déjà engagée reste consommable après la clôture', async () => {
  const base = creerFausseBase();
  const fermeture = new Date(Date.now() - 5_000);
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    saleClosedAt: fermeture,
    saleCloseReason: 'quota',
  });
  poserCommandeFlash(base, { flashCampaignId: 'campagne-a' });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirSucces(base, {});
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 1);
  assert.equal(campagne.saleClosedAt.getTime(), fermeture.getTime());
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(base.lireChemin('commandes/cmd-1').statut, 'payée');
});

test('une libération idempotente ne réécrit ni les compteurs ni les dates', async () => {
  const base = creerFausseBase();
  const fermeture = new Date(Date.now() - 5_000);
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    saleClosedAt: fermeture,
    saleCloseReason: 'quota',
  });
  poserCommandeFlash(base, { flashCampaignId: 'campagne-a' });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirAnnulation(base, {});
  const rouverte = base.lireChemin('flash_sale_campaigns/campagne-a');
  const reouverture = rouverte.saleReopenedAt.getTime();
  assert.ok(reouverture > fermeture.getTime());
  assert.equal(rouverte.produitsDetail[0].quantiteReservee, 0);

  await recevoirAnnulation(base, { eventId: 'evt-2' });
  const inchangee = base.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(inchangee.produitsDetail[0].quantiteReservee, 0);
  assert.equal(inchangee.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(inchangee.saleClosedAt.getTime(), fermeture.getTime());
  assert.equal(inchangee.saleReopenedAt.getTime(), reouverture);
  assert.equal(updatesCampagne(base, 'campagne-a').length, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
});

test('une consommation idempotente ne réécrit ni les compteurs ni les dates', async () => {
  const base = creerFausseBase();
  const fermeture = new Date(Date.now() - 5_000);
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    saleClosedAt: fermeture,
    saleCloseReason: 'quota',
  });
  poserCommandeFlash(base, { flashCampaignId: 'campagne-a' });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirSucces(base, {});
  await recevoirSucces(base, { eventId: 'evt-2' });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 1);
  assert.equal(campagne.saleClosedAt.getTime(), fermeture.getTime());
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(updatesCampagne(base, 'campagne-a').length, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
});

test('une tentative incertaine conserve la réservation et les dates', async () => {
  const base = creerFausseBase();
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    saleClosedAt: new Date(Date.now() - 5_000),
    saleCloseReason: 'quota',
  });
  const fermeture = base.lireChemin('flash_sale_campaigns/campagne-a').saleClosedAt.getTime();
  poserTentativeCreation(base, { flashCampaignId: 'campagne-a' });
  base.poser('flash_sale_reservations/attempt-1', {
    ...reservationHistorique('campagne-a', 'attempt-1', null),
    paymentIntentId: null,
  });
  await recevoirEchecCreation(base, {
    stripeError: erreurCreationStripe('StripeConnectionError', 'connection_error', undefined),
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(campagne.saleClosedAt.getTime(), fermeture);
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');
  assert.equal(updatesCampagne(base, 'campagne-a').length, 0);
});

test('un paiement multi-campagnes ne modifie pas les quotas des autres campagnes', async () => {
  const base = creerFausseBase();
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0));
  poserCampagne(base, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 0));
  poserCampagne(base, 'campagne-c', ligneCompteur('103', '100ml', 109, 4, 2, 1));
  const temoin = structuredClone(base.lireChemin('flash_sale_campaigns/campagne-c'));
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ],
    },
  });
  const campagneA = base.lireChemin('flash_sale_campaigns/campagne-a');
  const campagneB = base.lireChemin('flash_sale_campaigns/campagne-b');
  const campagneC = base.lireChemin('flash_sale_campaigns/campagne-c');
  const chemins = base.historique.at(-1)
    .filter((operation) => operation.type === 'update')
    .map((operation) => operation.path);

  assert.equal(resultat.ok, true);
  assert.equal(campagneA.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagneA.saleCloseReason, 'quota');
  assert.equal(campagneA.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(campagneB.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagneB.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(campagneB.produitsDetail[0].quotaInitial, 5);
  assert.equal(campagneB.saleClosedAt, undefined);
  assert.equal(campagneB.saleCloseReason, undefined);
  assert.deepEqual(campagneC, temoin);
  assert.deepEqual(chemins.filter((chemin) => chemin.startsWith('flash_sale_campaigns/')).sort(), [
    'flash_sale_campaigns/campagne-a',
    'flash_sale_campaigns/campagne-b',
  ]);
  assert.equal(chemins.some((chemin) => chemin.includes('stock')), false);
});

test('les Timestamp Firestore restent comparables lors d’une réouverture', async () => {
  const parSecondes = creerFausseBase();
  parSecondes.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    saleClosedAt: horodatageSecondes(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
  });
  parSecondes.poser(
    'flash_sale_reservations/attempt-ancien',
    reservationHistorique('campagne-a', 'attempt-ancien', 'pi_ancien')
  );
  assert.equal((await appliquerReservationFlash(parSecondes, {
    flash: null,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  })).ok, true);
  const secondes = parSecondes.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(secondes.saleReopenedAt instanceof Date, true);
  assert.equal(secondes.saleReopenedAt.getTime(), INSTANT_RESERVATION);
  assert.ok(secondes.saleReopenedAt.getTime() > INSTANT_RESERVATION - 5_000);
  assert.equal(secondes.produitsDetail[0].quantiteReservee, 0);

  const campagneToDate = {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    saleClosedAt: horodatageToDate(INSTANT_RESERVATION),
    saleCloseReason: 'quota',
  };
  const planToDate = preparerReservationFlash(demandeReservation({
    flash: null,
    ancienneReservation: reservationHistorique('campagne-a', 'attempt-ancien', 'pi_ancien'),
    campagneAncienne: campagneToDate,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  }));
  assert.equal(planToDate.ok, true);
  assert.equal(planToDate.campagnes[0].suivi.saleReopenedAt instanceof Date, true);
  assert.equal(planToDate.campagnes[0].suivi.saleReopenedAt.getTime(), INSTANT_RESERVATION + 1);
  assert.ok(planToDate.campagnes[0].suivi.saleReopenedAt.getTime() > INSTANT_RESERVATION);
});

function campagneClassee(champs = {}) {
  return {
    campaignId: 'campagne-classe',
    status: 'active',
    published: true,
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [ligneCompteur('101', '50ml', 90, 4, 0, 0)],
    ...champs,
  };
}

test('un brouillon est classé en cours', () => {
  const brouillon = campagneClassee({
    status: 'draft',
    published: false,
    endTimestamp: null,
  });
  const ferme = campagneClassee({
    status: 'closed',
    published: false,
    endTimestamp: null,
    closedAt: new Date(INSTANT_RESERVATION),
  });
  const avantBrouillon = structuredClone(brouillon);
  const avantFerme = structuredClone(ferme);

  assert.deepEqual(classerCampagne(brouillon, INSTANT_RESERVATION), {
    espace: 'encours',
    libelle: null,
  });
  assert.deepEqual(classerCampagne(ferme, INSTANT_RESERVATION), {
    espace: 'encours',
    libelle: null,
  });
  assert.deepEqual(brouillon, avantBrouillon);
  assert.deepEqual(ferme, avantFerme);
});

test('une campagne publiée vendable est classée en cours', () => {
  const campagne = campagneClassee();
  const avant = structuredClone(campagne);
  const maintenant = { seconds: 1_700_000_000, nanoseconds: 0 };

  assert.equal(campagneVendable(campagne, maintenant), true);
  assert.deepEqual(classerCampagne(campagne, maintenant), {
    espace: 'encours',
    libelle: null,
  });
  assert.deepEqual(campagne, avant);
});

test('une campagne épuisée reste en cours tant que la date de fin n est pas atteinte', () => {
  const campagne = campagneClassee({
    produitsDetail: [ligneCompteur('101', '50ml', 90, 4, 0, 4)],
    saleClosedAt: new Date(INSTANT_RESERVATION - 1_000),
    saleCloseReason: 'quota',
  });

  assert.equal(campagneEpuisee(campagne), true);
  assert.equal(campagneVendable(campagne, INSTANT_RESERVATION), false);
  assert.deepEqual(classerCampagne(campagne, INSTANT_RESERVATION), {
    espace: 'encours',
    libelle: null,
  });
});

test('une campagne expirée est classée dans l\'historique', () => {
  const campagne = campagneClassee({
    endTimestamp: INSTANT_RESERVATION - 1,
    saleClosedAt: { seconds: 1_699_999_999, nanoseconds: 0 },
    saleCloseReason: 'expired',
  });
  const maintenant = { seconds: 1_700_000_000, nanoseconds: 0 };

  assert.equal(campagneExpiree(campagne, INSTANT_RESERVATION), true);
  assert.deepEqual(classerCampagne(campagne, maintenant), {
    espace: 'historique',
    libelle: null,
  });
});

test('une réouverture de quota valide ramène la campagne en cours', () => {
  const campagne = campagneClassee({
    produitsDetail: [ligneCompteur('101', '50ml', 90, 4, 0, 1)],
    saleClosedAt: { seconds: 1_699_999_995, nanoseconds: 0 },
    saleCloseReason: 'quota',
    saleReopenedAt: new Date(INSTANT_RESERVATION),
    hiddenAt: new Date(INSTANT_RESERVATION - 2_000),
    hiddenBy: 'admin-test',
  });

  assert.equal(campagneVendable(campagne, INSTANT_RESERVATION), true);
  assert.deepEqual(classerCampagne(campagne, INSTANT_RESERVATION), {
    espace: 'encours',
    libelle: null,
  });
  assert.equal(campagne.hiddenAt instanceof Date, true);
  assert.equal(campagne.hiddenBy, 'admin-test');
});

test('une libération après expiration laisse la campagne dans l\'historique', () => {
  const campagne = campagneClassee({
    endTimestamp: INSTANT_RESERVATION - 1,
    produitsDetail: [ligneCompteur('101', '50ml', 90, 4, 0, 1)],
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
    saleReopenedAt: new Date(INSTANT_RESERVATION),
  });

  assert.equal(campagneExpiree(campagne, INSTANT_RESERVATION), true);
  assert.equal(campagneVendable(campagne, INSTANT_RESERVATION), false);
  assert.equal(classerCampagne(campagne, INSTANT_RESERVATION).espace, 'historique');
  assert.equal(classerCampagne(campagne, new Date(INSTANT_RESERVATION)).espace, 'historique');
});

test('les campagnes avec paiements en attente portent leur libellé', () => {
  const epuisee = campagneClassee({
    produitsDetail: [
      ligneCompteur('101', '50ml', 90, 2, 1, 1),
      ligneCompteur('102', '100ml', 100, 1, 0, 1),
    ],
    saleClosedAt: new Date(INSTANT_RESERVATION - 1_000),
    saleCloseReason: 'quota',
  });
  const expiree = campagneClassee({
    endTimestamp: INSTANT_RESERVATION - 1,
    produitsDetail: [ligneCompteur('101', '50ml', 90, 3, 2, 0)],
    saleClosedAt: new Date(INSTANT_RESERVATION - 1_000),
    saleCloseReason: 'expired',
  });
  const expireeEtEpuisee = campagneClassee({
    endTimestamp: INSTANT_RESERVATION - 1,
    produitsDetail: [ligneCompteur('101', '50ml', 90, 2, 1, 1)],
  });

  assert.deepEqual(classerCampagne(epuisee, INSTANT_RESERVATION), {
    espace: 'encours',
    libelle: 'Épuisée – paiement(s) en attente de confirmation',
  });
  assert.deepEqual(classerCampagne(expiree, INSTANT_RESERVATION), {
    espace: 'historique',
    libelle: 'Expirée – paiement(s) en attente de confirmation',
  });
  assert.equal(
    classerCampagne(expireeEtEpuisee, INSTANT_RESERVATION).libelle,
    'Expirée – paiement(s) en attente de confirmation'
  );
  assert.equal(epuisee.presentation, undefined);
  assert.equal(expiree.presentation, undefined);
});

test('une campagne épuisée encore ouverte ne peut pas être retirée de l\'historique', async () => {
  const base = creerFausseBase();
  poserDocumentsProteges(base);
  const avantProteges = documentsProteges(base);
  const campagne = campagneClassee({
    campaignId: 'epuisee-ouverte',
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [ligneCompteur('101', '50ml', 90, 4, 0, 4)],
    saleClosedAt: new Date(INSTANT_RESERVATION - 1_000),
    saleCloseReason: 'quota',
  });
  base.poser('flash_sale_campaigns/epuisee-ouverte', campagne);
  base.poser('flash_sales/epuisee-ouverte', {
    campaignId: 'epuisee-ouverte',
    endTimestamp: campagne.endTimestamp,
    produitsDetail: [{
      productId: '101',
      contenance: '50ml',
      prixFlash: 90,
      flashId: null,
      quantiteDisponible: 0,
    }],
  });
  const avantCampagne = structuredClone(base.lireChemin('flash_sale_campaigns/epuisee-ouverte'));
  const avantProjection = structuredClone(base.lireChemin('flash_sales/epuisee-ouverte'));
  const debut = base.historique.length;

  assert.equal(campagneEpuisee(campagne), true);
  assert.equal(campagneExpiree(campagne, INSTANT_RESERVATION), false);
  assert.ok(campagne.endTimestamp > INSTANT_RESERVATION);

  const error = await rejet(retirerCampagneHistorique({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'epuisee-ouverte',
    maintenantMs: INSTANT_RESERVATION,
  }));
  const apresCampagne = base.lireChemin('flash_sale_campaigns/epuisee-ouverte');
  const journal = base.historique.slice(debut);

  assert.equal(error.status, 409);
  assert.equal(error.code, 'CAMPAGNE_NON_TERMINEE');
  assert.equal(Object.hasOwn(apresCampagne, 'historyArchived'), false);
  assert.equal(apresCampagne.historyArchived, undefined);
  assert.deepEqual(apresCampagne, avantCampagne);
  assert.deepEqual(base.lireChemin('flash_sales/epuisee-ouverte'), avantProjection);
  assert.equal(journal.flat().some((operation) => (
    operation.type === 'update'
    || operation.type === 'set'
    || operation.type === 'create'
    || operation.type === 'delete'
  )), false);
  assert.deepEqual(journal.flat().map((operation) => operation.type), ['read']);
  assertZoneProtegee(base, avantProteges);
});

test('une campagne expirée peut être retirée de l\'historique sans toucher les pièces liées', async () => {
  const base = creerFausseBase();
  poserDocumentsProteges(base);
  base.poser('commandes/cmd-1', {
    statut: 'payée',
    marqueur: 'commande',
    stripePaymentIntentId: 'pi_1',
    paymentCreationAttempt: { status: 'succeeded', paymentIntentId: 'pi_1' },
  });
  const avantProteges = documentsProteges(base);
  const campagne = campagneClassee({
    campaignId: 'expiree-archive',
    endTimestamp: INSTANT_RESERVATION,
    produitsDetail: [ligneCompteur('101', '50ml', 90, 4, 0, 2)],
    saleClosedAt: new Date(INSTANT_RESERVATION),
    saleCloseReason: 'expired',
  });
  base.poser('flash_sale_campaigns/expiree-archive', campagne);
  const avantCampagne = structuredClone(base.lireChemin('flash_sale_campaigns/expiree-archive'));
  const debut = base.historique.length;

  assert.equal(campagneExpiree(campagne, INSTANT_RESERVATION), true);
  assert.equal(campagne.endTimestamp <= INSTANT_RESERVATION, true);

  const resultat = await retirerCampagneHistorique({
    db: base.db,
    adminUid: ADMIN,
    campaignId: 'expiree-archive',
    maintenantMs: INSTANT_RESERVATION,
  });
  const apresCampagne = base.lireChemin('flash_sale_campaigns/expiree-archive');
  const journal = base.historique.slice(debut);

  assert.equal(resultat.dejaArchivee, false);
  assert.equal(resultat.campagne.historyArchived, true);
  assert.equal(apresCampagne.historyArchived, true);
  assert.equal(apresCampagne.historyArchivedBy, ADMIN);
  assert.equal(apresCampagne.historyArchivedAt instanceof Date, true);
  assert.equal(apresCampagne.updatedAt instanceof Date, true);
  assert.equal(apresCampagne.campaignId, 'expiree-archive');
  assert.equal(apresCampagne.status, 'active');
  assert.equal(apresCampagne.published, true);
  assert.equal(apresCampagne.endTimestamp, INSTANT_RESERVATION);
  assert.deepEqual(apresCampagne.produitsDetail, avantCampagne.produitsDetail);
  assert.equal(apresCampagne.saleCloseReason, 'expired');
  assert.notEqual(apresCampagne, undefined);
  assert.deepEqual(
    journal.flat().map((operation) => ({ type: operation.type, path: operation.path })),
    [
      { type: 'read', path: 'flash_sale_campaigns/expiree-archive' },
      { type: 'update', path: 'flash_sale_campaigns/expiree-archive' },
    ]
  );
  assert.equal(journal.flat().some((operation) => operation.type === 'delete'), false);
  assert.deepEqual(base.lireChemin('commandes/cmd-1'), avantProteges.commande);
  assert.deepEqual(base.lireChemin('flash_sale_reservations/reservation-1'), avantProteges.reservation);
  assert.deepEqual(base.lireChemin('factures/facture-1'), avantProteges.facture);
  assert.deepEqual(base.lireChemin('stripe_webhook_events/evt-1'), avantProteges.evenement);
  assertZoneProtegee(base, avantProteges);
});

test('une publication dont tous les quotas sont à zéro est refusée sans écriture', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [
      ligneValide({ quota: 0, prixFlash: 90 }),
      ligneValide({
        productId: '102',
        contenance: '100ml',
        quota: 0,
        prixFlash: 100,
      }),
    ],
    genererIdentifiant: identifiants(
      'campagne-sans-quota',
      'flash-sans-quota',
      'flash-ligne-sans-1',
      'flash-ligne-sans-2'
    ),
  }));
  const avant = structuredClone(base.lireChemin('flash_sale_campaigns/campagne-sans-quota'));
  const operationsAvant = base.historique.length;

  const error = await rejet(publier(base, campagne.campaignId));

  assert.equal(error.code, 'CAMPAGNE_SANS_QUOTA');
  assert.equal(error.status, 409);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-sans-quota'), avant);
  assert.equal(base.lireChemin('flash_sales/campagne-sans-quota'), undefined);
  assert.deepEqual(
    base.historique.slice(operationsAvant).flat().map((operation) => operation.type),
    ['read', 'read', 'read']
  );
  verifierZoneIntouchable(base);
  verifierStockIntact(base);
});

test('une publication avec des quotas mixtes est acceptée', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [
      ligneValide({ quota: 4, prixFlash: 90 }),
      ligneValide({
        productId: '102',
        contenance: '100ml',
        quota: 0,
        prixFlash: 100,
      }),
    ],
    genererIdentifiant: identifiants(
      'campagne-mixte',
      'flash-mixte',
      'flash-ligne-mixte-1',
      'flash-ligne-mixte-2'
    ),
  }));

  const resultat = await publier(base, campagne.campaignId);

  assert.equal(resultat.campagne.status, 'active');
  assert.equal(resultat.campagne.published, true);
  assert.equal(resultat.campagne.produitsDetail.length, 2);
  assert.equal(resultat.campagne.produitsDetail[0].quotaInitial, 4);
  assert.equal(resultat.campagne.produitsDetail[1].quotaInitial, 0);
  assert.equal(resultat.campagne.espace, undefined);
  assert.equal(resultat.campagne.libelle, undefined);
  verifierZoneIntouchable(base);
  verifierStockIntact(base);
});

test('la projection publique publie le reste, y compris zéro', () => {
  const campagne = campagneClassee({
    campaignId: 'campagne-projection',
    produitsDetail: [
      {
        ...ligneCompteur('101', '50ml', 90, 4, 0, 0),
        flashId: 'flash-visible',
      },
      ligneCompteur('102', '100ml', 100, 3, 2, 1),
      ligneCompteur('103', '100ml', 80, 0, 0, 0),
    ],
  });
  const avant = structuredClone(campagne);
  const projection = construireProjectionActiveSale(campagne);

  assert.deepEqual(campagne, avant);
  assert.deepEqual(projection.produitsDetail, [
    {
      productId: '101',
      contenance: '50ml',
      prixFlash: 90,
      flashId: 'flash-visible',
      quantiteDisponible: 4,
    },
    {
      productId: '102',
      contenance: '100ml',
      prixFlash: 100,
      flashId: null,
      quantiteDisponible: 0,
    },
    {
      productId: '103',
      contenance: '100ml',
      prixFlash: 80,
      flashId: null,
      quantiteDisponible: 0,
    },
  ]);
  assert.equal(Object.hasOwn(projection, 'stockLeft'), false);
  assert.equal(projection.campaignId, 'campagne-projection');
});

test('le document source conserve les lignes à quota zéro', async () => {
  const base = baseProtegee();
  const campagne = await creerCampagneBrouillon(demande(base, {
    produitsDetail: [
      ligneValide({ quota: 4, prixFlash: 90 }),
      ligneValide({
        productId: '102',
        contenance: '100ml',
        quota: 0,
        prixFlash: 100,
      }),
    ],
    genererIdentifiant: identifiants(
      'campagne-source',
      'flash-source',
      'flash-ligne-source-1',
      'flash-ligne-source-2'
    ),
  }));

  await publier(base, campagne.campaignId);

  const source = base.lireChemin('flash_sale_campaigns/campagne-source');
  const projection = base.lireChemin('flash_sales/campagne-source');
  assert.equal(source.produitsDetail.length, 2);
  assert.equal(source.produitsDetail[0].quotaInitial, 4);
  assert.equal(source.produitsDetail[0].quantiteReservee, 0);
  assert.equal(source.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(source.produitsDetail[1].productId, '102');
  assert.equal(source.produitsDetail[1].quotaInitial, 0);
  assert.equal(source.produitsDetail[1].quantiteReservee, 0);
  assert.equal(source.produitsDetail[1].quantiteConsommee, 0);
  assert.deepEqual(
    projection.produitsDetail.map((ligne) => ligne.productId),
    ['101', '102']
  );
  assert.equal(projection.produitsDetail[0].quantiteDisponible, 4);
  assert.equal(projection.produitsDetail[1].quantiteDisponible, 0);
  assert.equal(source.presentation, undefined);
  assert.equal(Object.hasOwn(source, 'stockLeft'), false);
  verifierZoneIntouchable(base);
  verifierStockIntact(base);
});

const VENTE_ACTIVE = {
  marqueur: 'projection-intouchable',
  stockLeft: 7,
  produitsDetail: [{ productId: '101' }],
};

function poserVenteActive(base) {
  base.poser('flash_sales/active_sale', { ...VENTE_ACTIVE, produitsDetail: [{ productId: '101' }] });
}

function verifierVenteActive(base) {
  assert.deepEqual(base.lireChemin('flash_sales/active_sale'), {
    ...VENTE_ACTIVE,
    produitsDetail: [{ productId: '101' }],
  });
  assert.equal(
    base.historique.some((operations) => operations.some(
      (operation) => operation.path === 'flash_sales/active_sale'
    )),
    false
  );
}

function poserProjectionBoutique(base, campaignId, produitsDetail) {
  base.poser(`flash_sales/${campaignId}`, {
    campaignId,
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail,
  });
}

function assertOrdreProjection(operations, campaignId) {
  const ecritures = new Set(['create', 'update', 'set', 'delete']);
  const premiereEcriture = operations.findIndex((operation) => ecritures.has(operation.type));
  const lectures = operations
    .map((operation, index) => ({ operation, index }))
    .filter(({ operation }) => (
      operation.type === 'read' && operation.path === `flash_sales/${campaignId}`
    ));
  assert.ok(lectures.length >= 1);
  assert.equal(
    premiereEcriture === -1 || lectures.every(({ index }) => index < premiereEcriture),
    true
  );
  operationsSansLectureApresEcriture(operations);
}

function campagneDeuxLignes(campaignId, ligneVisible, ligneVide, champs = {}) {
  return {
    ...campagnePayable(campaignId, ligneVisible),
    produitsDetail: [ligneVisible, ligneVide],
    ...champs,
  };
}

test('une réservation qui épuise une campagne conserve sa projection à zéro', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0));
  poserProjectionBoutique(base, 'campagne-a', [
    { productId: '101', contenance: '50ml', prixFlash: 99, flashId: null },
  ]);
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');
  const operations = base.historique.at(-1);

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.equal(campagne.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').campaignId, 'campagne-a');
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-nouveau').status, 'reserved');
  assert.equal(operations.some((operation) => operation.path === 'flash_sales/campagne-a' && operation.type === 'delete'), false);
  assertOrdreProjection(operations, 'campagne-a');
  verifierVenteActive(base);
});

test('une réservation qui n\'épuise pas la campagne actualise le reste public', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 0));
  const projection = {
    campaignId: 'campagne-a',
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [{ productId: '101', contenance: '50ml', prixFlash: 99, flashId: null }],
  };
  base.poser('flash_sales/campagne-a', projection);
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const operations = base.historique.at(-1);

  assert.equal(resultat.ok, true);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').saleClosedAt, undefined);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 4);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quotaInitial, undefined);
  assert.equal(operations.some((operation) => (
    operation.path === 'flash_sales/campagne-a'
    && operation.type === 'set'
  )), true);
  assertOrdreProjection(operations, 'campagne-a');
  verifierVenteActive(base);
});

test('une libération qui rouvre une campagne recrée sa projection', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  const visible = ligneCompteur('101', '50ml', 99, 1, 1, 0);
  const vide = ligneCompteur('102', '100ml', 100, 1, 0, 1);
  base.poser('flash_sale_campaigns/campagne-a', campagneDeuxLignes('campagne-a', visible, vide, {
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
    hiddenAt: new Date(INSTANT_RESERVATION - 2_000),
    hiddenBy: 'admin-test',
  }));
  base.poser(
    'flash_sale_reservations/attempt-ancien',
    reservationHistorique('campagne-a', 'attempt-ancien', 'pi_ancien')
  );
  const resultat = await appliquerReservationFlash(base, {
    flash: null,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');
  const projection = base.lireChemin('flash_sales/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.produitsDetail[1].quantiteConsommee, 1);
  assert.ok(campagne.saleReopenedAt.getTime() > campagne.saleClosedAt.getTime());
  assert.equal(campagne.hiddenAt, undefined);
  assert.equal(campagne.hiddenBy, undefined);
  assert.deepEqual(projection.produitsDetail.map((ligne) => ligne.productId), ['101', '102']);
  assert.equal(projection.produitsDetail[0].quantiteDisponible, 1);
  assert.equal(projection.produitsDetail[1].quantiteDisponible, 0);
  assert.equal(projection.produitsDetail.some((ligne) => ligne.quotaInitial !== undefined), false);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail.length, 2);
  assertOrdreProjection(base.historique.at(-1), 'campagne-a');
  verifierVenteActive(base);
});

test('une campagne expirée ne recrée jamais sa projection après libération', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  base.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    endTimestamp: Date.now() - 1_000,
    saleClosedAt: new Date(Date.now() - 5_000),
    saleCloseReason: 'expired',
    hiddenAt: new Date(Date.now() - 4_000),
    hiddenBy: 'admin-test',
  });
  poserProjectionBoutique(base, 'campagne-a', [
    { productId: '101', contenance: '50ml', prixFlash: 99, flashId: null },
  ]);
  poserCommandeFlash(base, { flashCampaignId: 'campagne-a' });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );

  await recevoirAnnulation(base, {});
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(campagne.hiddenAt instanceof Date, true);
  assert.equal(campagne.hiddenBy, 'admin-test');
  assert.equal(base.lireChemin('flash_sales/campagne-a'), undefined);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'canceled');
  assert.equal(base.lireChemin('stripe_webhook_events/evt-1').status, 'processed');
  assertOrdreProjection(base.historique.at(-1), 'campagne-a');
  verifierVenteActive(base);

  const echec = creerFausseBase();
  poserVenteActive(echec);
  echec.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0)),
    endTimestamp: Date.now() - 1_000,
    hiddenAt: new Date(Date.now() - 4_000),
    hiddenBy: 'admin-test',
  });
  poserProjectionBoutique(echec, 'campagne-a', [
    { productId: '101', contenance: '50ml', prixFlash: 99, flashId: null },
  ]);
  poserTentativeCreation(echec, { flashCampaignId: 'campagne-a' });
  echec.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: null,
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirEchecCreation(echec, {});
  const apresEchec = echec.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(apresEchec.produitsDetail[0].quantiteReservee, 0);
  assert.equal(apresEchec.hiddenBy, 'admin-test');
  assert.equal(apresEchec.saleReopenedAt, undefined);
  assert.equal(echec.lireChemin('flash_sales/campagne-a'), undefined);
  assert.equal(echec.lireChemin('flash_sale_reservations/attempt-1').status, 'released');
  assert.equal(echec.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'refused');
  assertOrdreProjection(echec.historique.at(-1), 'campagne-a');
  verifierVenteActive(echec);
});

test('une campagne épuisée définitivement conserve sa projection à zéro', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  const ouverte = ligneCompteur('101', '50ml', 99, 1, 0, 0);
  const vide = ligneCompteur('102', '100ml', 100, 1, 0, 1);
  base.poser('flash_sale_campaigns/campagne-a', campagneDeuxLignes('campagne-a', ouverte, vide));
  poserProjectionBoutique(base, 'campagne-a', [
    { productId: '101', contenance: '50ml', prixFlash: 99, flashId: null },
    { productId: '102', contenance: '100ml', prixFlash: 100, flashId: null },
  ]);
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  const source = base.lireChemin('flash_sale_campaigns/campagne-a');

  assert.equal(resultat.ok, true);
  assert.equal(source.produitsDetail.length, 2);
  assert.equal(source.produitsDetail[0].quantiteReservee, 1);
  assert.equal(source.produitsDetail[1].quotaInitial, 1);
  assert.equal(source.saleCloseReason, 'quota');
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 0);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[1].quantiteDisponible, 0);
  verifierVenteActive(base);
});

test('une annulation répétée ne modifie pas une seconde fois les compteurs ou la projection', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  const fermeture = new Date(Date.now() - 5_000);
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    saleClosedAt: fermeture,
    saleCloseReason: 'quota',
    hiddenAt: new Date(Date.now() - 4_000),
    hiddenBy: 'admin-test',
  });
  poserCommandeFlash(base, { flashCampaignId: 'campagne-a' });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirAnnulation(base, {});
  const apres = base.lireChemin('flash_sale_campaigns/campagne-a');
  const projection = structuredClone(base.lireChemin('flash_sales/campagne-a'));
  assert.equal(apres.produitsDetail[0].quantiteReservee, 0);
  assert.equal(apres.hiddenAt, undefined);
  assert.ok(projection.produitsDetail.length >= 1);

  await recevoirAnnulation(base, { eventId: 'evt-2' });
  const inchangee = base.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(inchangee.produitsDetail[0].quantiteReservee, 0);
  assert.equal(inchangee.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(inchangee.saleClosedAt.getTime(), fermeture.getTime());
  assert.equal(inchangee.saleReopenedAt.getTime(), apres.saleReopenedAt.getTime());
  assert.deepEqual(base.lireChemin('flash_sales/campagne-a'), projection);
  assert.equal(updatesCampagne(base, 'campagne-a').length, 0);
  assert.equal(base.historique.at(-1).some((operation) => (
    operation.path === 'flash_sales/campagne-a'
    && (operation.type === 'create' || operation.type === 'delete' || operation.type === 'update')
  )), false);
  verifierVenteActive(base);
});

test('une consommation Stripe fonctionne après disparition de la projection', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    saleClosedAt: new Date(Date.now() - 5_000),
    saleCloseReason: 'quota',
  });
  poserCommandeFlash(base, { flashCampaignId: 'campagne-a' });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirSucces(base, {});
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');
  const operations = base.historique.at(-1);

  assert.equal(campagne.produitsDetail[0].quantiteReservee, 0);
  assert.equal(campagne.produitsDetail[0].quantiteConsommee, 1);
  assert.equal(campagne.saleReopenedAt, undefined);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 0);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.equal(base.lireChemin('commandes/cmd-1').statut, 'payée');
  assert.equal(base.lireChemin('stripe_webhook_events/evt-1').status, 'processed');
  assert.equal(operations.some((operation) => operation.type === 'create' && operation.path === 'flash_sales/campagne-a'), true);
  assert.equal(operations.some((operation) => String(operation.path || '').startsWith('factures')), false);
  assert.equal(operations.some((operation) => String(operation.path || '').startsWith('produits')), false);
  assertOrdreProjection(operations, 'campagne-a');
  verifierVenteActive(base);
});

test('un webhook de succès reconstruit une projection vendable absente', async () => {
  const absente = creerFausseBase();
  poserCampagneFuture(absente, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  poserCommandeFlash(absente, { flashCampaignId: 'campagne-a' });
  absente.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirSucces(absente, {});
  assert.equal(absente.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(absente.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 4);
  assert.equal(absente.lireChemin('flash_sales/campagne-a').produitsDetail[0].quotaInitial, undefined);
  assert.equal(absente.historique.at(-1).some((operation) => (
    operation.path === 'flash_sales/campagne-a' && operation.type === 'create'
  )), true);

  const presente = creerFausseBase();
  poserVenteActive(presente);
  poserCampagneFuture(presente, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 1, 0));
  const projection = {
    campaignId: 'campagne-a',
    endTimestamp: Date.now() + 3_600_000,
    produitsDetail: [{ productId: '101', contenance: '50ml', prixFlash: 99, flashId: null }],
  };
  presente.poser('flash_sales/campagne-a', projection);
  poserCommandeFlash(presente, { flashCampaignId: 'campagne-a' });
  presente.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirSucces(presente, {});
  const projectionApresSucces = presente.lireChemin('flash_sales/campagne-a');
  assert.equal(projectionApresSucces.campaignId, projection.campaignId);
  assert.equal(projectionApresSucces.produitsDetail[0].quantiteDisponible, 4);
  assert.equal(projectionApresSucces.produitsDetail[0].quotaInitial, undefined);
  assert.equal(projectionApresSucces.produitsDetail[0].quantiteReservee, undefined);
  assert.equal(projectionApresSucces.produitsDetail[0].quantiteConsommee, undefined);
  assert.equal(presente.lireChemin('flash_sale_campaigns/campagne-a').hiddenAt, undefined);
  verifierVenteActive(presente);
});

test('une tentative uncertain conserve réservation, masquage et projection', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagneFuture(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0), {
    hiddenAt: new Date(Date.now() - 4_000),
    hiddenBy: 'admin-test',
    saleClosedAt: new Date(Date.now() - 5_000),
    saleCloseReason: 'quota',
  });
  const projection = {
    campaignId: 'campagne-a',
    endTimestamp: Date.now() + 3_600_000,
    produitsDetail: [{ productId: '101', contenance: '50ml', prixFlash: 99, flashId: null }],
  };
  base.poser('flash_sales/campagne-a', projection);
  poserTentativeCreation(base, { flashCampaignId: 'campagne-a' });
  base.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'reserved',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: null,
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirEchecCreation(base, {
    stripeError: erreurCreationStripe('StripeConnectionError', 'api_connection_error', undefined),
  });
  const campagne = base.lireChemin('flash_sale_campaigns/campagne-a');
  assert.equal(campagne.produitsDetail[0].quantiteReservee, 1);
  assert.equal(campagne.hiddenBy, 'admin-test');
  assert.equal(campagne.saleCloseReason, 'quota');
  assert.deepEqual(base.lireChemin('flash_sales/campagne-a'), projection);
  assert.equal(base.lireChemin('flash_sale_reservations/attempt-1').status, 'reserved');
  assert.equal(base.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');
  assert.equal(base.historique.at(-1).some((operation) => String(operation.path || '').startsWith('flash_sales/')), false);
  verifierVenteActive(base);

  const tardif = creerFausseBase();
  poserCampagneFuture(tardif, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 1, 0));
  tardif.poser('flash_sales/campagne-a', projection);
  poserTentativeCreation(tardif, { flashCampaignId: 'campagne-a' });
  tardif.poser('flash_sale_reservations/attempt-1', {
    uid: 'client-1',
    commandeId: 'cmd-1',
    attemptId: 'attempt-1',
    currency: 'eur',
    status: 'consumed',
    montantCents: 17800,
    campaignId: 'campagne-a',
    paymentIntentId: null,
    lignes: [ligneVendue('101', '50ml', 9900)],
  });
  await recevoirEchecCreation(tardif, {});
  assert.equal(tardif.lireChemin('commandes/cmd-1').paymentCreationAttempt.status, 'uncertain');
  assert.equal(tardif.lireChemin('flash_sale_reservations/attempt-1').status, 'consumed');
  assert.deepEqual(tardif.lireChemin('flash_sales/campagne-a'), projection);
  assert.equal(tardif.historique.at(-1).some((operation) => operation.path === 'flash_sales/campagne-a'), false);
});

test('un paiement multi-campagnes ne supprime que les projections des campagnes concernées', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0));
  poserCampagne(base, 'campagne-b', ligneCompteur('102', '30ml', 79, 5, 0, 0));
  poserCampagne(base, 'campagne-c', ligneCompteur('103', '100ml', 109, 4, 0, 0));
  const temoin = structuredClone(base.lireChemin('flash_sale_campaigns/campagne-c'));
  poserProjectionBoutique(base, 'campagne-a', [
    { productId: '101', contenance: '50ml', prixFlash: 99, flashId: null },
  ]);
  const projectionB = {
    campaignId: 'campagne-b',
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [{ productId: '102', contenance: '30ml', prixFlash: 79, flashId: null }],
  };
  base.poser('flash_sales/campagne-b', projectionB);
  const projectionC = {
    campaignId: 'campagne-c',
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [{ productId: '103', contenance: '100ml', prixFlash: 109, flashId: null }],
  };
  base.poser('flash_sales/campagne-c', projectionC);
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      groupes: [
        { campaignId: 'campagne-a', lignes: [ligneVendue('101', '50ml', 9900)] },
        { campaignId: 'campagne-b', lignes: [ligneVendue('102', '30ml', 7900)] },
      ],
    },
  });
  const operations = base.historique.at(-1);

  assert.equal(resultat.ok, true);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').saleCloseReason, 'quota');
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-b').saleClosedAt, undefined);
  assert.equal(base.lireChemin('flash_sales/campagne-b').campaignId, projectionB.campaignId);
  assert.equal(
    base.lireChemin('flash_sales/campagne-b').produitsDetail[0].quantiteDisponible,
    4
  );
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-c'), temoin);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-c'), projectionC);
  assertOrdreProjection(operations, 'campagne-a');
  assertOrdreProjection(operations, 'campagne-b');
  assert.equal(operations.some((operation) => operation.path === 'flash_sales/campagne-c'), false);
  verifierVenteActive(base);
});

test('une transaction concurrente ne crée pas deux projections', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  base.poser('flash_sale_campaigns/campagne-a', {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 2, 2, 0)),
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
    hiddenAt: new Date(INSTANT_RESERVATION - 4_000),
    hiddenBy: 'admin-test',
  });
  base.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  base.poser(
    'flash_sale_reservations/attempt-2',
    reservationHistorique('campagne-a', 'attempt-2', 'pi_2')
  );
  const course = await Promise.all([
    appliquerReservationFlash(base, {
      flash: null,
      annulationConfirmee: true,
      paymentIntentAnnuleId: 'pi_1',
      previousAttempt: { attemptId: 'attempt-1', flashCampaignId: 'campagne-a' },
    }),
    appliquerReservationFlash(base, {
      flash: null,
      annulationConfirmee: true,
      paymentIntentAnnuleId: 'pi_2',
      previousAttempt: { attemptId: 'attempt-2', flashCampaignId: 'campagne-a' },
    }),
  ]);

  assert.equal(course.every((resultat) => resultat.ok === true), true);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').hiddenAt, undefined);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail.length, 1);
  assert.ok(base.lireConflits() >= 1);
  verifierVenteActive(base);
});

test('flash_sales/active_sale reste strictement inchangé', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 1, 0, 0));
  poserProjectionBoutique(base, 'campagne-a', [
    { productId: '101', contenance: '50ml', prixFlash: 99, flashId: null },
  ]);
  await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 0);
  verifierVenteActive(base);
});

function poserDocumentsProteges(base) {
  base.poser('flash_sale_reservations/reservation-1', { status: 'reserved', marqueur: 'reservation' });
  base.poser('commandes/cmd-1', { statut: 'en_attente', marqueur: 'commande' });
  base.poser('promo_codes/CODE', { status: 'active', marqueur: 'promo' });
  base.poser('factures/facture-1', { numero: 'F-1' });
  base.poser('stripe_webhook_events/evt-1', { status: 'processed' });
  base.poser('produits/101', { stock: 100, stockInfini: true });
  base.poser('flash_sales/active_sale', {
    marqueur: 'projection-intouchable',
    stockLeft: 7,
    produitsDetail: [{ productId: '101' }],
  });
}

function documentsProteges(base) {
  return {
    reservation: base.lireChemin('flash_sale_reservations/reservation-1'),
    commande: base.lireChemin('commandes/cmd-1'),
    promo: base.lireChemin('promo_codes/CODE'),
    facture: base.lireChemin('factures/facture-1'),
    evenement: base.lireChemin('stripe_webhook_events/evt-1'),
    stock: base.lireChemin('produits/101'),
    venteActive: base.lireChemin('flash_sales/active_sale'),
  };
}

function campagneReconciliation(id, champs = {}) {
  return {
    campaignId: id,
    status: 'active',
    published: true,
    endTimestamp: INSTANT_RESERVATION - 1,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 0, 0)],
    hiddenAt: new Date(INSTANT_RESERVATION - 8_000),
    hiddenBy: 'admin-test',
    ...champs,
  };
}

async function lancerReconciliation(base) {
  const debut = base.historique.length;
  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  return { resultat, journal: base.historique.slice(debut) };
}

function transactionsDuJournal(journal) {
  return journal.filter((operations) => operations.some((operation) => operation.type !== 'query'));
}

function assertAucuneEcriture(journal) {
  const ecritures = journal.flat().filter((operation) => (
    operation.type === 'create'
    || operation.type === 'update'
    || operation.type === 'set'
    || operation.type === 'delete'
  ));
  assert.deepEqual(ecritures, []);
}

function assertOrdreReconciliation(operations) {
  operationsSansLectureApresEcriture(operations);
  const ecriture = operations.findIndex((operation) => (
    operation.type === 'update' || operation.type === 'delete' || operation.type === 'create'
  ));
  const lectureSource = operations.findIndex((operation) => (
    operation.type === 'read' && operation.path.startsWith('flash_sale_campaigns/')
  ));
  const lectureProjection = operations.findIndex((operation) => (
    operation.type === 'read' && operation.path.startsWith('flash_sales/')
  ));
  assert.ok(lectureSource >= 0);
  assert.ok(lectureProjection > lectureSource);
  assert.ok(ecriture > lectureProjection);
  assert.equal(operations.some((operation) => operation.path === 'flash_sales/active_sale'), false);
}

function assertZoneProtegee(base, avant) {
  assert.deepEqual(documentsProteges(base), avant);
  assert.equal(
    base.historique.some((operations) => operations.some((operation) => (
      operation.path === 'flash_sales/active_sale'
      || String(operation.path || '').startsWith('flash_sale_reservations/')
      || String(operation.path || '').startsWith('commandes/')
      || String(operation.path || '').startsWith('promo_codes/')
      || String(operation.path || '').startsWith('factures/')
      || String(operation.path || '').startsWith('stripe_webhook_events/')
      || String(operation.path || '').startsWith('produits/')
    ))),
    false
  );
}

test('une campagne publiée expirée avec projection est réconciliée', async () => {
  const base = creerFausseBase();
  poserDocumentsProteges(base);
  const avantProteges = documentsProteges(base);
  const produits = [ligneCompteur('101', '50ml', 99, 4, 1, 1)];
  base.poser('flash_sale_campaigns/expiree', campagneReconciliation('expiree', {
    produitsDetail: produits,
  }));
  base.poser('flash_sales/expiree', {
    campaignId: 'expiree',
    endTimestamp: INSTANT_RESERVATION - 1,
    produitsDetail: [{ productId: '101', contenance: '50ml', prixFlash: 99, flashId: null }],
  });

  const { resultat, journal } = await lancerReconciliation(base);
  const source = base.lireChemin('flash_sale_campaigns/expiree');
  const transaction = transactionsDuJournal(journal)[0];

  assert.deepEqual(resultat, {
    examinees: 1,
    cloturees: 1,
    projectionsSupprimees: 1,
    erreurs: [],
    complete: true,
  });
  assert.equal(source.saleCloseReason, 'expired');
  assert.equal(source.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(source.updatedAt.getTime(), INSTANT_RESERVATION);
  assert.deepEqual(source.produitsDetail, produits);
  assert.equal(source.hiddenBy, 'admin-test');
  assert.equal(source.hiddenAt.getTime(), INSTANT_RESERVATION - 8_000);
  assert.equal(base.lireChemin('flash_sales/expiree'), undefined);
  assertOrdreReconciliation(transaction);
  assertZoneProtegee(base, avantProteges);
});

test('une campagne expirée reste clôturée quand elle a encore du disponible ou une réservation', async () => {
  const base = creerFausseBase();
  poserDocumentsProteges(base);
  base.poser('flash_sale_campaigns/disponible', campagneReconciliation('disponible', {
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 0, 0)],
  }));
  base.poser('flash_sales/disponible', { campaignId: 'disponible', produitsDetail: [] });
  base.poser('flash_sale_campaigns/reservee', campagneReconciliation('reservee', {
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 2, 0)],
  }));
  base.poser('flash_sales/reservee', { campaignId: 'reservee', produitsDetail: [] });

  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  const disponible = base.lireChemin('flash_sale_campaigns/disponible');
  const reservee = base.lireChemin('flash_sale_campaigns/reservee');

  assert.equal(resultat.cloturees, 2);
  assert.equal(resultat.projectionsSupprimees, 2);
  assert.equal(disponible.produitsDetail[0].quantiteReservee, 0);
  assert.equal(disponible.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(disponible.saleCloseReason, 'expired');
  assert.equal(reservee.produitsDetail[0].quantiteReservee, 2);
  assert.equal(reservee.produitsDetail[0].quantiteConsommee, 0);
  assert.equal(reservee.saleCloseReason, 'expired');
  assert.equal(base.lireChemin('flash_sales/disponible'), undefined);
  assert.equal(base.lireChemin('flash_sales/reservee'), undefined);
});

test('une clôture quota expirée devient une clôture expired', async () => {
  const base = creerFausseBase();
  const produits = [ligneCompteur('101', '50ml', 99, 1, 0, 1)];
  const fermetureQuota = new Date(INSTANT_RESERVATION - 5_000);
  base.poser('flash_sale_campaigns/quota', campagneReconciliation('quota', {
    produitsDetail: produits,
    saleClosedAt: fermetureQuota,
    saleCloseReason: 'quota',
  }));
  base.poser('flash_sales/quota', { campaignId: 'quota', produitsDetail: [] });

  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  const source = base.lireChemin('flash_sale_campaigns/quota');

  assert.equal(resultat.cloturees, 1);
  assert.equal(resultat.projectionsSupprimees, 1);
  assert.equal(source.saleCloseReason, 'expired');
  assert.equal(source.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.ok(source.saleClosedAt.getTime() > fermetureQuota.getTime());
  assert.deepEqual(source.produitsDetail, produits);
  assert.equal(base.lireChemin('flash_sales/quota'), undefined);
});

test('une campagne déjà expirée perd seulement une projection résiduelle', async () => {
  const base = creerFausseBase();
  const fermeture = new Date(INSTANT_RESERVATION - 10_000);
  const miseAJour = new Date(INSTANT_RESERVATION - 9_000);
  base.poser('flash_sale_campaigns/deja', campagneReconciliation('deja', {
    saleClosedAt: fermeture,
    saleCloseReason: 'expired',
    updatedAt: miseAJour,
  }));
  base.poser('flash_sales/deja', { campaignId: 'deja', produitsDetail: [{ productId: '101' }] });

  const premier = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  const source = base.lireChemin('flash_sale_campaigns/deja');

  assert.deepEqual(premier, {
    examinees: 1,
    cloturees: 0,
    projectionsSupprimees: 1,
    erreurs: [],
    complete: true,
  });
  assert.equal(source.saleClosedAt.getTime(), fermeture.getTime());
  assert.equal(source.saleCloseReason, 'expired');
  assert.equal(source.updatedAt.getTime(), miseAJour.getTime());
  assert.equal(base.lireChemin('flash_sales/deja'), undefined);
});

test('un deuxième appel de réconciliation n\'écrit plus rien', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/expiree', campagneReconciliation('expiree'));
  base.poser('flash_sales/expiree', { campaignId: 'expiree', produitsDetail: [] });
  await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  const apresPremier = structuredClone(base.lireChemin('flash_sale_campaigns/expiree'));
  const debut = base.historique.length;

  const second = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });

  assert.deepEqual(second, {
    examinees: 1,
    cloturees: 0,
    projectionsSupprimees: 0,
    erreurs: [],
    complete: true,
  });
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/expiree'), apresPremier);
  assert.equal(base.lireChemin('flash_sales/expiree'), undefined);
  assertAucuneEcriture(base.historique.slice(debut));
});

test('un brouillon, une campagne en cours et une campagne épuisée non expirée restent inchangés', async () => {
  const base = creerFausseBase();
  poserDocumentsProteges(base);
  const avantProteges = documentsProteges(base);
  const brouillon = {
    campaignId: 'brouillon',
    status: 'draft',
    published: false,
    endTimestamp: null,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 0, 0)],
  };
  const enCours = campagneReconciliation('encours', {
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
  });
  const epuisee = campagneReconciliation('epuisee', {
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 1, 0, 1)],
    saleClosedAt: new Date(INSTANT_RESERVATION - 5_000),
    saleCloseReason: 'quota',
  });
  base.poser('flash_sale_campaigns/brouillon', brouillon);
  base.poser('flash_sale_campaigns/encours', enCours);
  base.poser('flash_sale_campaigns/epuisee', epuisee);
  base.poser('flash_sales/encours', { campaignId: 'encours', produitsDetail: [{ productId: '101' }] });
  base.poser('flash_sales/epuisee', { campaignId: 'epuisee', produitsDetail: [{ productId: '101' }] });

  const { resultat, journal } = await lancerReconciliation(base);

  assert.deepEqual(resultat, {
    examinees: 0,
    cloturees: 0,
    projectionsSupprimees: 0,
    erreurs: [],
    complete: true,
  });
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/brouillon'), brouillon);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/encours'), enCours);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/epuisee'), epuisee);
  assert.deepEqual(base.lireChemin('flash_sales/encours'), {
    campaignId: 'encours',
    produitsDetail: [{ productId: '101' }],
  });
  assert.deepEqual(base.lireChemin('flash_sales/epuisee'), {
    campaignId: 'epuisee',
    produitsDetail: [{ productId: '101' }],
  });
  assertAucuneEcriture(journal);
  assert.equal(journal.some((operations) => operations.some(
    (operation) => operation.path === 'flash_sales/active_sale'
  )), false);
  assertZoneProtegee(base, avantProteges);
});

test('une campagne expirée sans projection est clôturée sans suppression', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/sans-projection', campagneReconciliation('sans-projection'));

  const { resultat, journal } = await lancerReconciliation(base);
  const source = base.lireChemin('flash_sale_campaigns/sans-projection');
  const transaction = transactionsDuJournal(journal)[0];

  assert.deepEqual(resultat, {
    examinees: 1,
    cloturees: 1,
    projectionsSupprimees: 0,
    erreurs: [],
    complete: true,
  });
  assert.equal(source.saleCloseReason, 'expired');
  assert.equal(source.campaignId, 'sans-projection');
  assert.equal(base.lireChemin('flash_sales/sans-projection'), undefined);
  assert.equal(transaction.some((operation) => operation.type === 'delete'), false);
  assertOrdreReconciliation(transaction);
});

test('GET /admin/flash-campaigns reste sans écriture', async () => {
  const base = creerFausseBase();
  base.poser('flash_sale_campaigns/expiree', campagneReconciliation('expiree'));
  const debut = base.historique.length;
  const liste = await listerCampagnes({ db: base.db, adminUid: ADMIN });
  const journal = base.historique.slice(debut);

  assert.equal(liste.length, 1);
  assert.equal(liste[0].campaignId, 'expiree');
  assert.equal(liste[0].saleCloseReason, undefined);
  assertAucuneEcriture(journal);
  assert.deepEqual(journal.flat().map((operation) => operation.type), ['query']);

  const source = fs.readFileSync(cheminAdminFlash, 'utf8');
  const lecture = source.slice(
    source.indexOf('router.get("/admin/flash-campaigns"'),
    source.indexOf('router.post("/admin/flash-campaigns/reconcile-expired"')
  );
  assert.equal(lecture.includes('listerCampagnes'), true);
  assert.equal(lecture.includes('reconcilierCampagnesExpirees'), false);
  assert.equal(lecture.includes('runTransaction'), false);
});

function poserCandidateExpiree(base, id) {
  base.poser(`flash_sale_campaigns/${id}`, campagneReconciliation(id));
  base.poser(`flash_sales/${id}`, {
    campaignId: id,
    produitsDetail: [{ productId: '101', contenance: '50ml', prixFlash: 99, flashId: null }],
  });
}

function provoquerConflits(base, limites, observateur) {
  const original = base.db.runTransaction.bind(base.db);
  let injection = false;
  base.db.runTransaction = async (operation) => {
    if (injection) return original(operation);
    const tentatives = new Map();
    const vues = new Set();
    return original(async (transaction) => {
      const lire = transaction.get.bind(transaction);
      transaction.get = async (cible) => {
        const snap = await lire(cible);
        if (cible.collection === 'flash_sale_campaigns' && !vues.has(cible.id)) {
          vues.add(cible.id);
          if (observateur) observateur(cible.id);
        }
        const limite = limites.get(cible.path);
        const deja = tentatives.get(cible.path) || 0;
        if (Number.isInteger(limite) && deja < limite && !injection) {
          tentatives.set(cible.path, deja + 1);
          injection = true;
          try {
            await original(async (tx) => {
              await tx.get(cible);
              tx.update(cible, { campaignId: cible.id });
            });
          } finally {
            injection = false;
          }
        }
        return snap;
      };
      return operation(transaction);
    });
  };
}

test('l\'échec d\'une campagne laisse les autres se réconcilier', async () => {
  const base = creerFausseBase();
  poserDocumentsProteges(base);
  const avantProteges = documentsProteges(base);
  poserCandidateExpiree(base, 'campagne-a');
  poserCandidateExpiree(base, 'campagne-b');
  poserCandidateExpiree(base, 'campagne-c');
  const initialeB = base.lireChemin('flash_sale_campaigns/campagne-b');
  const projectionB = base.lireChemin('flash_sales/campagne-b');
  const initialeC = base.lireChemin('flash_sale_campaigns/campagne-c');
  const projectionC = base.lireChemin('flash_sales/campagne-c');
  const ordre = [];
  let photo = null;
  provoquerConflits(base, new Map([
    ['flash_sale_campaigns/campagne-b', 5],
  ]), (id) => {
    ordre.push(id);
    if (id === 'campagne-c') {
      photo = {
        a: base.lireChemin('flash_sale_campaigns/campagne-a'),
        b: base.lireChemin('flash_sale_campaigns/campagne-b'),
        c: base.lireChemin('flash_sale_campaigns/campagne-c'),
        projectionB: base.lireChemin('flash_sales/campagne-b'),
        projectionC: base.lireChemin('flash_sales/campagne-c'),
      };
    }
  });

  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });

  assert.deepEqual(ordre, ['campagne-a', 'campagne-b', 'campagne-c']);
  assert.equal(photo.a.saleCloseReason, 'expired');
  assert.deepEqual(photo.b, initialeB);
  assert.deepEqual(photo.c, initialeC);
  assert.deepEqual(photo.projectionB, projectionB);
  assert.deepEqual(photo.projectionC, projectionC);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').saleCloseReason, 'expired');
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-a'), photo.a);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-b'), initialeB);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-b'), projectionB);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').saleCloseReason, 'expired');
  assert.equal(base.lireChemin('flash_sales/campagne-a'), undefined);
  assert.equal(base.lireChemin('flash_sales/campagne-c'), undefined);
  assert.deepEqual(resultat, {
    examinees: 3,
    cloturees: 2,
    projectionsSupprimees: 2,
    complete: false,
    erreurs: [{
      campaignId: 'campagne-b',
      code: 'TRANSACTION_CONFLIT',
      message: 'Transaction abandonnée après plusieurs conflits',
    }],
  });
  assert.equal(base.lireConflits(), 5);
  assertZoneProtegee(base, avantProteges);
});

test('un conflit temporaire ne compte la campagne qu\'une fois', async () => {
  const base = creerFausseBase();
  poserCandidateExpiree(base, 'campagne-temporaire');
  provoquerConflits(base, new Map([
    ['flash_sale_campaigns/campagne-temporaire', 1],
  ]));

  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  const source = base.lireChemin('flash_sale_campaigns/campagne-temporaire');

  assert.deepEqual(resultat, {
    examinees: 1,
    cloturees: 1,
    projectionsSupprimees: 1,
    erreurs: [],
    complete: true,
  });
  assert.equal(source.saleCloseReason, 'expired');
  assert.equal(source.saleClosedAt.getTime(), INSTANT_RESERVATION);
  assert.equal(base.lireChemin('flash_sales/campagne-temporaire'), undefined);
  assert.equal(base.lireConflits(), 1);
});

test('une réconciliation sans erreur conserve les champs de réponse', async () => {
  const base = creerFausseBase();
  poserCandidateExpiree(base, 'campagne-ok');

  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });

  assert.deepEqual(Object.keys(resultat).sort(), [
    'cloturees',
    'complete',
    'erreurs',
    'examinees',
    'projectionsSupprimees',
  ]);
  assert.equal(resultat.complete, true);
  assert.deepEqual(resultat.erreurs, []);
  assert.equal(resultat.examinees, 1);
  assert.equal(resultat.cloturees, 1);
  assert.equal(resultat.projectionsSupprimees, 1);
});

function reponseHttp() {
  const enregistrement = { status: 200, body: undefined };
  const res = {
    status(code) {
      enregistrement.status = code;
      return this;
    },
    json(body) {
      enregistrement.body = body;
      return this;
    },
  };
  return { res, enregistrement };
}

function gestionnaireReconciliation(baseDb) {
  const source = fs.readFileSync(cheminAdminFlash, 'utf8');
  const debut = source.indexOf('router.post("/admin/flash-campaigns/reconcile-expired", requireAdmin, async (req, res) => {');
  const fin = source.indexOf('router.post("/admin/flash-campaigns/reconcile-projections"');
  assert.ok(debut > 0 && fin > debut);
  const bloc = source.slice(debut, fin);
  const finCorps = bloc.lastIndexOf('});');
  assert.ok(finCorps > bloc.indexOf('async (req, res) =>'));
  const corps = `${bloc.slice(bloc.indexOf('async (req, res) =>'), finCorps)} }`;
  const envoyerResultatCampagne = new Function(
    `${source.slice(
      source.indexOf('function envoyerResultatCampagne'),
      source.indexOf('// Publication volontairement coupée')
    )}\nreturn envoyerResultatCampagne;`
  )();
  return new Function(
    'db',
    'reconcilierCampagnesExpirees',
    'reponseReconciliationExpiree',
    'envoyerResultatCampagne',
    'logAdminAction',
    `return ${corps};`
  )(baseDb, reconcilierCampagnesExpirees, reponseReconciliationExpiree, envoyerResultatCampagne, async () => {});
}

function provoquerTypeError(base, id) {
  const original = base.db.runTransaction.bind(base.db);
  const ordre = [];
  base.db.runTransaction = (operation) => original(async (transaction) => {
    const lire = transaction.get.bind(transaction);
    transaction.get = async (cible) => {
      const snap = await lire(cible);
      if (cible.collection === 'flash_sale_campaigns') ordre.push(cible.id);
      if (cible.path === `flash_sale_campaigns/${id}`) {
        snap.data = () => {
          const absent = undefined;
          return absent.produitsDetail;
        };
      }
      return snap;
    };
    return operation(transaction);
  });
  return ordre;
}

function rejeterExecutionFirestore(base, id) {
  const original = base.db.runTransaction.bind(base.db);
  base.db.runTransaction = (operation) => original(async (transaction) => {
    let visee = false;
    const lire = transaction.get.bind(transaction);
    transaction.get = async (cible) => {
      if (cible.path === `flash_sale_campaigns/${id}`) visee = true;
      return lire(cible);
    };
    const valeur = await operation(transaction);
    if (visee) {
      const error = new Error('Document introuvable');
      error.code = 'NOT_FOUND';
      throw error;
    }
    return valeur;
  });
}

test('une anomalie de programmation interrompt la réconciliation', async () => {
  const base = creerFausseBase();
  poserCandidateExpiree(base, 'campagne-a');
  poserCandidateExpiree(base, 'campagne-b');
  poserCandidateExpiree(base, 'campagne-c');
  const initialeB = base.lireChemin('flash_sale_campaigns/campagne-b');
  const initialeC = base.lireChemin('flash_sale_campaigns/campagne-c');
  const projectionC = base.lireChemin('flash_sales/campagne-c');
  const ordre = provoquerTypeError(base, 'campagne-b');

  const error = await rejet(reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  }));

  assert.equal(error instanceof TypeError, true);
  assert.equal(error.code, undefined);
  assert.equal(String(error.message).includes('produitsDetail'), true);
  assert.deepEqual(ordre, ['campagne-a', 'campagne-b']);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').saleCloseReason, 'expired');
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-b'), initialeB);
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-c'), initialeC);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-c'), projectionC);
});

test('une erreur Firestore définitive isole une campagne dès le premier essai', async () => {
  const base = creerFausseBase();
  poserCandidateExpiree(base, 'campagne-a');
  poserCandidateExpiree(base, 'campagne-b');
  poserCandidateExpiree(base, 'campagne-c');
  const initialeB = base.lireChemin('flash_sale_campaigns/campagne-b');
  const projectionB = base.lireChemin('flash_sales/campagne-b');
  rejeterExecutionFirestore(base, 'campagne-b');

  const resultat = await reconcilierCampagnesExpirees({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });

  assert.deepEqual(resultat, {
    examinees: 3,
    cloturees: 2,
    projectionsSupprimees: 2,
    complete: false,
    erreurs: [{
      campaignId: 'campagne-b',
      code: 'NOT_FOUND',
      message: 'Document introuvable',
    }],
  });
  assert.equal(base.lireConflits(), 0);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').saleCloseReason, 'expired');
  assert.deepEqual(base.lireChemin('flash_sale_campaigns/campagne-b'), initialeB);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-b'), projectionB);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-c').saleCloseReason, 'expired');
  assert.equal(base.lireChemin('flash_sales/campagne-c'), undefined);
});

test('le gestionnaire de réconciliation distingue le succès complet du résultat partiel', async () => {
  const complete = creerFausseBase();
  poserCandidateExpiree(complete, 'campagne-ok');
  const httpComplet = reponseHttp();
  await gestionnaireReconciliation(complete.db)(
    { adminUid: ADMIN },
    httpComplet.res
  );

  assert.equal(httpComplet.enregistrement.status, 200);
  assert.equal(httpComplet.enregistrement.body.success, true);
  assert.equal(httpComplet.enregistrement.body.complete, true);
  assert.equal(httpComplet.enregistrement.body.examinees, 1);
  assert.equal(httpComplet.enregistrement.body.cloturees, 1);
  assert.equal(httpComplet.enregistrement.body.projectionsSupprimees, 1);
  assert.deepEqual(httpComplet.enregistrement.body.erreurs, []);
  assert.equal(complete.lireChemin('flash_sale_campaigns/campagne-ok').saleCloseReason, 'expired');

  const partiel = creerFausseBase();
  poserCandidateExpiree(partiel, 'campagne-a');
  poserCandidateExpiree(partiel, 'campagne-b');
  rejeterExecutionFirestore(partiel, 'campagne-b');
  const httpPartiel = reponseHttp();
  await gestionnaireReconciliation(partiel.db)(
    { adminUid: ADMIN },
    httpPartiel.res
  );

  assert.equal(httpPartiel.enregistrement.status, 207);
  assert.equal(httpPartiel.enregistrement.body.success, false);
  assert.equal(httpPartiel.enregistrement.body.complete, false);
  assert.equal(httpPartiel.enregistrement.body.examinees, 2);
  assert.equal(httpPartiel.enregistrement.body.cloturees, 1);
  assert.equal(httpPartiel.enregistrement.body.projectionsSupprimees, 1);
  assert.deepEqual(httpPartiel.enregistrement.body.erreurs, [{
    campaignId: 'campagne-b',
    code: 'NOT_FOUND',
    message: 'Document introuvable',
  }]);
  assert.equal(partiel.lireChemin('flash_sale_campaigns/campagne-a').saleCloseReason, 'expired');
  assert.equal(partiel.lireChemin('flash_sale_campaigns/campagne-b').saleCloseReason, undefined);
});

test('une erreur avant la boucle atteint le traitement de la route', async () => {
  const appels = [];
  const base = {
    collection() {
      appels.push('collection');
      throw new Error('La préparation ne doit pas lire les campagnes');
    },
  };
  const erreurDirecte = await rejet(reconcilierCampagnesExpirees({
    db: base,
    adminUid: '   ',
    maintenantMs: INSTANT_RESERVATION,
  }));
  assert.equal(erreurDirecte.code, 'ADMIN_REQUIS');
  assert.equal(erreurDirecte.status, 403);
  assert.deepEqual(appels, []);

  const http = reponseHttp();
  await gestionnaireReconciliation(base)(
    { adminUid: '' },
    http.res
  );

  assert.equal(http.enregistrement.status, 403);
  assert.equal(http.enregistrement.body.error, 'ADMIN_REQUIS');
  assert.equal(http.enregistrement.body.message, 'Accès administrateur requis');
  assert.equal(http.enregistrement.body.success, undefined);
  assert.equal(http.enregistrement.body.complete, undefined);
  assert.equal(http.enregistrement.body.erreurs, undefined);
  assert.deepEqual(appels, []);

  const indisponible = reponseHttp();
  await gestionnaireReconciliation(null)(
    { adminUid: ADMIN },
    indisponible.res
  );
  assert.equal(indisponible.enregistrement.status, 503);
  assert.equal(indisponible.enregistrement.body.error, 'Firestore indisponible');
  assert.equal(indisponible.enregistrement.body.complete, undefined);
});

function gestionnaireLectureFlash(baseDb, signature, signatureSuivante) {
  const source = fs.readFileSync(cheminAdminFlash, 'utf8');
  const debut = source.indexOf(signature);
  const finDemandee = source.indexOf(signatureSuivante);
  const relatifSuivant = debut >= 0
    ? source.slice(debut + signature.length).search(/\n\s*router\./)
    : -1;
  const finProchaineRoute = relatifSuivant >= 0
    ? debut + signature.length + relatifSuivant
    : finDemandee;
  const fin = Math.min(finDemandee, finProchaineRoute);
  assert.ok(debut > 0 && fin > debut);
  const bloc = source.slice(debut, fin);
  const finCorps = bloc.lastIndexOf('});');
  assert.ok(finCorps > bloc.indexOf('async (req, res) =>'));
  const corps = `${bloc.slice(bloc.indexOf('async (req, res) =>'), finCorps)} }`;
  const presenterCampagneFlash = new Function(
    'classerCampagne',
    `${source.slice(
      source.indexOf('function presenterCampagneFlash'),
      source.indexOf('router.get("/admin/flash-campaigns"')
    )}\nreturn presenterCampagneFlash;`
  )(classerCampagne);
  const envoyerResultatCampagne = new Function(
    `${source.slice(
      source.indexOf('function envoyerResultatCampagne'),
      source.indexOf('// Publication volontairement coupée')
    )}\nreturn envoyerResultatCampagne;`
  )();
  return new Function(
    'db',
    'listerCampagnes',
    'lireCampagne',
    'presenterCampagneFlash',
    'envoyerResultatCampagne',
    `return ${corps};`
  )(
    baseDb,
    listerCampagnes,
    lireCampagne,
    presenterCampagneFlash,
    envoyerResultatCampagne
  );
}

test('les lectures admin ajoutent presentation sans écrire', async () => {
  const base = creerFausseBase();
  const maintenant = Date.now();
  const brouillon = {
    campaignId: 'brouillon',
    status: 'draft',
    published: false,
    endTimestamp: null,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 0, 0)],
  };
  const vendable = {
    campaignId: 'vendable',
    status: 'active',
    published: true,
    endTimestamp: maintenant + 3_600_000,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 0, 0)],
  };
  const expiree = {
    campaignId: 'expiree',
    status: 'active',
    published: true,
    endTimestamp: maintenant - 60_000,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 0, 0)],
  };
  const expireeReservee = {
    campaignId: 'expiree-reservee',
    status: 'active',
    published: true,
    endTimestamp: maintenant - 60_000,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 2, 0)],
  };
  const epuisee = {
    campaignId: 'epuisee',
    status: 'active',
    published: true,
    endTimestamp: maintenant + 3_600_000,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 1, 0, 1)],
  };
  const epuiseeReservee = {
    campaignId: 'epuisee-reservee',
    status: 'active',
    published: true,
    endTimestamp: maintenant + 3_600_000,
    produitsDetail: [ligneCompteur('101', '50ml', 99, 4, 1, 3)],
  };
  for (const campagne of [brouillon, vendable, expiree, expireeReservee, epuisee, epuiseeReservee]) {
    base.poser(`flash_sale_campaigns/${campagne.campaignId}`, campagne);
  }
  const avant = new Map(
    [brouillon, vendable, expiree, expireeReservee, epuisee, epuiseeReservee]
      .map((campagne) => [campagne.campaignId, base.lireChemin(`flash_sale_campaigns/${campagne.campaignId}`)])
  );
  const debut = base.historique.length;
  const http = reponseHttp();
  await gestionnaireLectureFlash(
    base.db,
    'router.get("/admin/flash-campaigns", requireAdmin, async (req, res) => {',
    'router.post("/admin/flash-campaigns/reconcile-expired"'
  )({ adminUid: ADMIN }, http.res);
  const apres = Date.now();
  const journal = base.historique.slice(debut);

  assert.equal(http.enregistrement.status, 200);
  assert.equal(http.enregistrement.body.success, true);
  assert.equal(http.enregistrement.body.campagnes.length, 6);
  assertAucuneEcriture(journal);
  assert.deepEqual(journal.flat().map((operation) => operation.type), ['query']);

  const parId = new Map(
    http.enregistrement.body.campagnes.map((campagne) => [campagne.campaignId, campagne])
  );
  for (const [id, stockee] of avant) {
    const rendue = parId.get(id);
    const classeAvant = classerCampagne(stockee, maintenant);
    const classeApres = classerCampagne(stockee, apres);
    assert.deepEqual(classeAvant, classeApres);
    assert.deepEqual(rendue.presentation, classeAvant);
    assert.equal(rendue.status, stockee.status);
    assert.deepEqual(rendue.produitsDetail, stockee.produitsDetail);
    assert.equal(Object.hasOwn(base.lireChemin(`flash_sale_campaigns/${id}`), 'presentation'), false);
    assert.deepEqual(base.lireChemin(`flash_sale_campaigns/${id}`), stockee);
  }
  assert.equal(parId.get('brouillon').presentation.espace, 'encours');
  assert.equal(parId.get('brouillon').presentation.libelle, null);
  assert.equal(parId.get('vendable').presentation.espace, 'encours');
  assert.equal(parId.get('vendable').presentation.libelle, null);
  assert.equal(parId.get('expiree').presentation.espace, 'historique');
  assert.equal(parId.get('expiree').presentation.libelle, null);
  assert.equal(parId.get('epuisee').presentation.espace, 'encours');
  assert.equal(parId.get('epuisee').presentation.libelle, null);
  assert.equal(parId.get('expiree-reservee').presentation.espace, 'historique');
  assert.equal(
    parId.get('expiree-reservee').presentation.libelle,
    'Expirée – paiement(s) en attente de confirmation'
  );
  assert.equal(parId.get('epuisee-reservee').presentation.espace, 'encours');
  assert.equal(
    parId.get('epuisee-reservee').presentation.libelle,
    'Épuisée – paiement(s) en attente de confirmation'
  );

  const debutDetail = base.historique.length;
  const detail = reponseHttp();
  await gestionnaireLectureFlash(
    base.db,
    'router.get("/admin/flash-campaigns/:campaignId", requireAdmin, async (req, res) => {',
    'router.post("/admin/flash-campaigns/:campaignId/publish"'
  )({ adminUid: ADMIN, params: { campaignId: 'expiree-reservee' } }, detail.res);

  assert.equal(detail.enregistrement.status, 200);
  assert.equal(detail.enregistrement.body.success, true);
  assert.equal(detail.enregistrement.body.campagne.campaignId, 'expiree-reservee');
  assert.deepEqual(detail.enregistrement.body.campagne.presentation, {
    espace: 'historique',
    libelle: 'Expirée – paiement(s) en attente de confirmation',
  });
  assert.equal(detail.enregistrement.body.campagne.produitsDetail[0].quantiteReservee, 2);
  assertAucuneEcriture(base.historique.slice(debutDetail));
  assert.equal(
    Object.hasOwn(base.lireChemin('flash_sale_campaigns/expiree-reservee'), 'presentation'),
    false
  );

  const absente = reponseHttp();
  await gestionnaireLectureFlash(
    base.db,
    'router.get("/admin/flash-campaigns/:campaignId", requireAdmin, async (req, res) => {',
    'router.post("/admin/flash-campaigns/:campaignId/publish"'
  )({ adminUid: ADMIN, params: { campaignId: 'inconnue' } }, absente.res);
  assert.equal(absente.enregistrement.status, 404);
  assert.equal(absente.enregistrement.body.error, 'CAMPAGNE_INTROUVABLE');
  assert.equal(absente.enregistrement.body.campagne, undefined);
});

test('une campagne vendable sans projection est reconstruite depuis le canonique', () => {
  const campagne = campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 3, 1, 0));
  const etat = preparerEtatProjection({
    campaignId: 'campagne-a',
    existe: false,
    campagne,
    produitsDetail: campagne.produitsDetail,
    maintenantMs: INSTANT_RESERVATION,
    mode: 'reserver',
  });
  assert.equal(etat.effet, 'creer');
  assert.equal(etat.projection.produitsDetail[0].quantiteDisponible, 2);
  assert.equal(etat.projection.produitsDetail[0].quotaInitial, undefined);
  assert.equal(etat.projection.produitsDetail[0].quantiteReservee, undefined);
  assert.equal(etat.projection.produitsDetail[0].quantiteConsommee, undefined);
});

test('une campagne expiree sans projection n est pas republiee', () => {
  const campagne = {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 3, 0, 0)),
    endTimestamp: INSTANT_RESERVATION - 1,
  };
  const etat = preparerEtatProjection({
    campaignId: 'campagne-a',
    existe: false,
    campagne,
    produitsDetail: campagne.produitsDetail,
    maintenantMs: INSTANT_RESERVATION,
    mode: 'consommer',
  });
  assert.equal(etat.effet, null);
});

test('une campagne expiree avec projection residuelle est retiree sans recreation', () => {
  const campagne = {
    ...campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 3, 0, 0)),
    endTimestamp: INSTANT_RESERVATION - 1,
  };
  const etat = preparerEtatProjection({
    campaignId: 'campagne-a',
    existe: true,
    campagne,
    produitsDetail: campagne.produitsDetail,
    maintenantMs: INSTANT_RESERVATION,
    mode: 'consommer',
  });
  assert.equal(etat.effet, 'retirer');
});

test('une projection existante sans quantiteDisponible est actualisee', () => {
  const campagne = campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 3, 0, 0));
  const etat = preparerEtatProjection({
    campaignId: 'campagne-a',
    existe: true,
    campagne,
    produitsDetail: campagne.produitsDetail,
    maintenantMs: INSTANT_RESERVATION,
    mode: 'reserver',
  });
  assert.equal(etat.effet, 'actualiser');
  assert.equal(etat.projection.produitsDetail[0].quantiteDisponible, 3);
});

test('une reservation recree la projection absente et baisse le reste', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 3, 0, 0));
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  assert.equal(resultat.ok, true);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 2);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quotaInitial, undefined);
});

test('deux contenances restent independantes apres reservation', async () => {
  const base = creerFausseBase();
  poserVenteActive(base);
  base.poser('flash_sale_campaigns/campagne-a', campagneDeuxLignes(
    'campagne-a',
    ligneCompteur('101', '50ml', 99, 3, 0, 0),
    ligneCompteur('101', '100ml', 120, 1, 0, 0)
  ));
  const resultat = await appliquerReservationFlash(base, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900, 2)],
    },
  });
  const projection = base.lireChemin('flash_sales/campagne-a');
  assert.equal(resultat.ok, true);
  assert.equal(projection.produitsDetail[0].quantiteDisponible, 1);
  assert.equal(projection.produitsDetail[1].quantiteDisponible, 1);
});

test('la migration de projections est idempotente et ignore les campagnes expirees', async () => {
  const base = creerFausseBase();
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 4, 1, 0));
  base.poser('flash_sales/campagne-a', {
    campaignId: 'campagne-a',
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [{ productId: '101', contenance: '50ml', prixFlash: 99, flashId: null }],
  });
  base.poser('flash_sale_campaigns/campagne-expiree', {
    ...campagnePayable('campagne-expiree', ligneCompteur('102', '30ml', 79, 2, 0, 0)),
    endTimestamp: INSTANT_RESERVATION - 1,
  });
  const reservationsAvant = structuredClone(base.lireChemin('flash_sale_reservations') || null);
  const premier = await reconcilierProjectionsPubliques({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  assert.equal(premier.actualisees, 1);
  assert.equal(premier.creees, 0);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 3);
  assert.equal(base.lireChemin('flash_sales/campagne-expiree'), undefined);
  assert.equal(base.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);

  const second = await reconcilierProjectionsPubliques({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  assert.equal(second.inchangees, 1);
  assert.equal(second.actualisees, 0);
  assert.equal(second.creees, 0);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 3);
  assert.deepEqual(base.lireChemin('flash_sale_reservations') || null, reservationsAvant);
});

test('la migration recree une projection vendable absente', async () => {
  const base = creerFausseBase();
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 5, 0, 0));
  const resultat = await reconcilierProjectionsPubliques({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  assert.equal(resultat.creees, 1);
  assert.equal(base.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 5);
});

test('une projection deja a jour reste inchangee apres migration', async () => {
  const base = creerFausseBase();
  const campagne = campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 4, 1, 0));
  poserCampagne(base, 'campagne-a', ligneCompteur('101', '50ml', 99, 4, 1, 0));
  base.poser('flash_sales/campagne-a', construireProjectionActiveSale(campagne));
  const avant = structuredClone(base.lireChemin('flash_sales/campagne-a'));
  const resultat = await reconcilierProjectionsPubliques({
    db: base.db,
    adminUid: ADMIN,
    maintenantMs: INSTANT_RESERVATION,
  });
  assert.equal(resultat.inchangees, 1);
  assert.equal(resultat.actualisees, 0);
  assert.equal(resultat.creees, 0);
  assert.deepEqual(base.lireChemin('flash_sales/campagne-a'), avant);
});

test('la reservation, la consommation et la liberation mettent a jour le reste public', async () => {
  const reservation = creerFausseBase();
  poserVenteActive(reservation);
  poserCampagne(reservation, 'campagne-a', ligneCompteur('101', '50ml', 99, 3, 0, 0));
  reservation.poser('flash_sales/campagne-a', construireProjectionActiveSale(
    campagnePayable('campagne-a', ligneCompteur('101', '50ml', 99, 3, 0, 0))
  ));
  const reservee = await appliquerReservationFlash(reservation, {
    flash: {
      campaignId: 'campagne-a',
      lignes: [ligneVendue('101', '50ml', 9900)],
    },
  });
  assert.equal(reservee.ok, true);
  assert.equal(reservation.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 1);
  assert.equal(reservation.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 2);

  const consommation = creerFausseBase();
  poserVenteActive(consommation);
  poserCampagneFuture(consommation, 'campagne-a', ligneCompteur('101', '50ml', 99, 3, 1, 0));
  consommation.poser('flash_sales/campagne-a', {
    campaignId: 'campagne-a',
    endTimestamp: Date.now() + 3_600_000,
    produitsDetail: [{
      productId: '101',
      contenance: '50ml',
      prixFlash: 99,
      flashId: null,
      quantiteDisponible: 2,
    }],
  });
  poserCommandeFlash(consommation, { flashCampaignId: 'campagne-a' });
  consommation.poser(
    'flash_sale_reservations/attempt-1',
    reservationHistorique('campagne-a', 'attempt-1', 'pi_1')
  );
  await recevoirSucces(consommation, {});
  assert.equal(consommation.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(consommation.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteConsommee, 1);
  assert.equal(consommation.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 2);

  const liberation = creerFausseBase();
  poserVenteActive(liberation);
  poserCampagne(liberation, 'campagne-a', ligneCompteur('101', '50ml', 99, 3, 1, 0));
  liberation.poser('flash_sales/campagne-a', {
    campaignId: 'campagne-a',
    endTimestamp: INSTANT_RESERVATION + 3_600_000,
    produitsDetail: [{
      productId: '101',
      contenance: '50ml',
      prixFlash: 99,
      flashId: null,
      quantiteDisponible: 2,
    }],
  });
  liberation.poser(
    'flash_sale_reservations/attempt-ancien',
    reservationHistorique('campagne-a', 'attempt-ancien', 'pi_ancien')
  );
  const liberee = await appliquerReservationFlash(liberation, {
    flash: null,
    annulationConfirmee: true,
    paymentIntentAnnuleId: 'pi_ancien',
    previousAttempt: { attemptId: 'attempt-ancien', flashCampaignId: 'campagne-a' },
  });
  assert.equal(liberee.ok, true);
  assert.equal(liberation.lireChemin('flash_sale_campaigns/campagne-a').produitsDetail[0].quantiteReservee, 0);
  assert.equal(liberation.lireChemin('flash_sales/campagne-a').produitsDetail[0].quantiteDisponible, 3);
});

test('le PaymentIntent existant est reutilise avant toute nouvelle reservation', () => {
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const reuse = source.indexOf('Réutilisation du PaymentIntent existant');
  const reservationTx = source.indexOf('// 1. Réserver la commande AVANT tout appel à Stripe.');
  const stripe = source.indexOf('paymentIntent = await creerPaymentIntentStripe');
  assert.ok(reuse > 0 && reservationTx > reuse && stripe > reservationTx);
  const blocReuse = source.slice(reuse, reservationTx);
  assert.equal(blocReuse.includes('return res.json({'), true);
  assert.equal(blocReuse.includes('clientSecret: ancienIntent.client_secret'), true);
  assert.equal(blocReuse.includes('ecrireReservationFlash'), false);
});

test('le refus de reservation avant Stripe confirme paymentIntentCreated false', () => {
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const debutReservation = source.indexOf('if (!reservation.ok)');
  const debutStripe = source.indexOf('paymentIntent = await creerPaymentIntentStripe');
  assert.ok(debutReservation > 0 && debutStripe > debutReservation);
  const bloc = source.slice(debutReservation, debutStripe);
  assert.equal(bloc.includes('paymentIntentCreated: false'), true);
  const apresStripe = source.slice(debutStripe);
  assert.equal(apresStripe.includes('paymentIntentCreated: false'), false);
  const reuse = source.indexOf('Réutilisation du PaymentIntent existant');
  const reservationTx = source.indexOf('// 1. Réserver la commande AVANT tout appel à Stripe.');
  assert.ok(reuse > 0 && reservationTx > reuse);
});
