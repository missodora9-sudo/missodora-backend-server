// Tests unitaires du telechargement de facture : erreurs GCS asynchrones,
// objet memoire absent, classification 404/403/5xx, en-tetes HTTP.
// Aucun acces Firestore/GCS de production.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const express = require('express');
const { creerServiceFactures } = require('./factures.js');
const { creerStorageAdapterMemoire } = require('./storageAdapterMemoire.js');
const {
  creerStorageAdapterGCS,
  classerErreurLectureGcs,
} = require('./storageAdapterGCS.js');
const { creerRouteurInvoiceDownload } = require('./routes/invoiceDownload.js');
const { creerRouteurAdminInvoiceDownload } = require('./routes/adminInvoiceDownload.js');

const resultats = [];

function noter(nom, ok, detail = '') {
  resultats.push({ nom, ok, detail });
  console.log(`${ok ? '[OK]' : '[ECHEC]'} ${nom}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

async function verifierAsync(nom, fn) {
  try {
    const detail = await fn();
    noter(nom, true, typeof detail === 'string' ? detail : '');
  } catch (error) {
    noter(nom, false, error.message);
  }
}

function factureReady(extras = {}) {
  return {
    uid: 'uid-1',
    status: 'ready',
    storageProvider: 'gcs',
    storageObjectName: 'factures/2026/FAC-2026-000001_cmd_absent.pdf',
    invoiceNumber: 'FAC-2026-000001',
    amountCents: 14999,
    ...extras,
  };
}

function creerDbFacture(facture) {
  return {
    collection() {
      return {
        doc() {
          return {
            async get() {
              return {
                exists: !!facture,
                data: () => facture,
              };
            },
          };
        },
      };
    },
  };
}

function creerRes({ endImpl } = {}) {
  const res = new EventEmitter();
  res.headersSent = false;
  res.destroyed = false;
  res.closed = false;
  res.writableEnded = false;
  res.headers = {};
  res.chunks = [];
  res.destroyCalls = [];
  res.jsonBody = null;
  res.statusCode = 200;
  res.setHeader = function setHeader(cle, valeur) {
    this.headers[String(cle).toLowerCase()] = valeur;
  };
  res.status = function status(code) {
    this.statusCode = code;
    return this;
  };
  res.json = function json(body) {
    this.headersSent = true;
    this.jsonBody = body;
    return this;
  };
  res.end = endImpl || function end(data) {
    this.headersSent = true;
    if (data !== undefined) this.chunks.push(data);
    this.writableEnded = true;
    this.emit('finish');
  };
  res.destroy = function destroy(erreur) {
    this.destroyed = true;
    this.destroyCalls.push(erreur || null);
  };
  return res;
}

function adapterCreateInutilise() {
  return {
    async create() {
      throw new Error('CREATE_INTERDIT_DANS_CE_TEST');
    },
    async delete() {
      throw new Error('DELETE_INTERDIT_DANS_CE_TEST');
    },
  };
}

function erreurGcs(code, message) {
  const erreur = new Error(message);
  erreur.code = code;
  return erreur;
}

async function lireStream(flux) {
  const morceaux = [];
  for await (const morceau of flux) {
    morceaux.push(Buffer.isBuffer(morceau) ? morceau : Buffer.from(morceau));
  }
  return Buffer.concat(morceaux);
}

function bucketQuiTelecharge(impl) {
  return {
    file() {
      return {
        download: impl,
      };
    },
  };
}

async function avecServeur(app, fn) {
  const serveur = http.createServer(app);
  await new Promise((resolve) => serveur.listen(0, '127.0.0.1', resolve));
  const adresse = serveur.address();
  const url = `http://127.0.0.1:${adresse.port}`;
  try {
    return await fn(url);
  } finally {
    await new Promise((resolve, reject) => {
      serveur.close((erreur) => (erreur ? reject(erreur) : resolve()));
    });
  }
}

const commandePayee = {
  userId: 'uid-1',
  statut: 'payée',
  stripePaymentIntentId: 'pi_test',
  detailFacturation: [
    {
      nom: 'Extrait test',
      quantite: 1,
      prixUnitaire: 10,
      sousTotalCents: 1000,
    },
  ],
  montantRecalcule: 1000,
  reductionAppliquee: 0,
};

function commandeAvecStatut(statut, extras = {}) {
  return { ...commandePayee, statut, ...extras };
}

function serviceFactureCapturant(compteur) {
  return {
    async assurerFacture() {
      compteur.assurer += 1;
      return factureReady();
    },
    async telechargerFacture(_commandeId, _uid, res) {
      compteur.telecharger += 1;
      res.setHeader('Content-Type', 'application/pdf');
      res.end(Buffer.from('%PDF-1.4'));
      return true;
    },
  };
}

async function fetchAdminFacture(commande, { serviceFactures, logAdminActionStrict } = {}) {
  const app = express();
  app.use(
    creerRouteurAdminInvoiceDownload({
      db: dbCommande(commande),
      serviceFactures,
      requireAdmin(req, _res, next) {
        req.adminUid = 'admin-1';
        next();
      },
      logAdminActionStrict,
    }),
  );
  return avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/admin/factures/cmd-1/telecharger`);
    const buffer = Buffer.from(await reponse.arrayBuffer());
    let json = null;
    const contentType = String(reponse.headers.get('content-type') || '');
    if (contentType.toLowerCase().includes('application/json')) {
      try {
        json = JSON.parse(buffer.toString('utf8'));
      } catch {
        json = null;
      }
    }
    return { status: reponse.status, json, buffer, contentType };
  });
}

function dbCommande(commande) {
  return {
    collection(nom) {
      return {
        doc() {
          return {
            async get() {
              if (nom === 'commandes') {
                return {
                  exists: true,
                  data: () => commande,
                };
              }
              return { exists: false, data: () => null };
            },
          };
        },
      };
    },
  };
}

await verifierAsync('classerErreurLectureGcs : 404 -> STORAGE_OBJET_INTROUVABLE', () => {
  const classe = classerErreurLectureGcs(erreurGcs(404, 'No such object: bucket/factures/2026/x.pdf'));
  assert.equal(classe.message, 'STORAGE_OBJET_INTROUVABLE');
  assert.equal(classe.code, 'STORAGE_OBJET_INTROUVABLE');
});

await verifierAsync('classerErreurLectureGcs : 403 n est pas un objet absent', () => {
  const classe = classerErreurLectureGcs(erreurGcs(403, 'No such object'));
  assert.equal(classe.message, 'STORAGE_ACCES_REFUSE');
  assert.equal(classe.code, 'STORAGE_ACCES_REFUSE');
  assert.notEqual(classe.message, 'STORAGE_OBJET_INTROUVABLE');
});

await verifierAsync('classerErreurLectureGcs : 429 et 5xx -> STORAGE_INDISPONIBLE', () => {
  for (const code of [429, 500, 502, 503, 504]) {
    const classe = classerErreurLectureGcs(erreurGcs(code, `http ${code}`));
    assert.equal(classe.message, 'STORAGE_INDISPONIBLE', `code ${code}`);
    assert.equal(classe.code, 'STORAGE_INDISPONIBLE', `code ${code}`);
  }
});

await verifierAsync('download GCS : objet 404 throw STORAGE_OBJET_INTROUVABLE', async () => {
  const adapter = creerStorageAdapterGCS({
    bucketName: 'test-bucket',
    isIsolatedTest: false,
    bucket: bucketQuiTelecharge(async () => {
      throw erreurGcs(404, 'No such object: test-bucket/factures/2026/x.pdf');
    }),
  });
  await assert.rejects(
    () => adapter.download('factures/2026/x.pdf'),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_OBJET_INTROUVABLE');
      return true;
    },
  );
});

await verifierAsync('download GCS : 403 throw STORAGE_ACCES_REFUSE', async () => {
  const adapter = creerStorageAdapterGCS({
    bucketName: 'test-bucket',
    isIsolatedTest: false,
    bucket: bucketQuiTelecharge(async () => {
      throw erreurGcs(403, 'Forbidden');
    }),
  });
  await assert.rejects(
    () => adapter.download('factures/2026/x.pdf'),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_ACCES_REFUSE');
      return true;
    },
  );
});

await verifierAsync('download GCS : 5xx throw STORAGE_INDISPONIBLE', async () => {
  const adapter = creerStorageAdapterGCS({
    bucketName: 'test-bucket',
    isIsolatedTest: false,
    bucket: bucketQuiTelecharge(async () => {
      throw erreurGcs(503, 'Service Unavailable');
    }),
  });
  await assert.rejects(
    () => adapter.download('factures/2026/x.pdf'),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_INDISPONIBLE');
      return true;
    },
  );
});

await verifierAsync('download GCS : succes bufferise avant flux', async () => {
  const pdf = Buffer.from('%PDF-1.4 test');
  const adapter = creerStorageAdapterGCS({
    bucketName: 'test-bucket',
    isIsolatedTest: false,
    bucket: bucketQuiTelecharge(async () => [pdf]),
  });
  const flux = await adapter.download('factures/2026/ok.pdf');
  const contenu = await lireStream(flux);
  assert.equal(contenu.subarray(0, 4).toString('latin1'), '%PDF');
  assert.equal(contenu.equals(pdf), true);
});

await verifierAsync('adapter memoire : objet absent throw STORAGE_OBJET_INTROUVABLE', async () => {
  const { adapter } = creerStorageAdapterMemoire();
  await assert.rejects(
    () => adapter.download('factures/2026/absent.pdf'),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_OBJET_INTROUVABLE');
      return true;
    },
  );
});

await verifierAsync('erreur asynchrone GCS 404 : throw avant en-tetes, pas de destroy', async () => {
  const adapter = {
    ...adapterCreateInutilise(),
    async download() {
      const flux = new Readable({ read() {} });
      process.nextTick(() => {
        flux.emit('error', erreurGcs(404, 'No such object: bucket/factures/2026/x.pdf'));
      });
      return flux;
    },
  };
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes();
  await assert.rejects(
    () => service.telechargerFacture('cmd-1', 'uid-1', res),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_OBJET_INTROUVABLE');
      return true;
    },
  );
  assert.equal(res.headersSent, false);
  assert.equal(res.destroyCalls.length, 0);
  assert.equal(res.jsonBody, null);
  assert.equal(Object.keys(res.headers).length, 0);
});

await verifierAsync('telechargerFacture memoire objet absent : throw sans destroy', async () => {
  const { adapter } = creerStorageAdapterMemoire();
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes();
  await assert.rejects(
    () => service.telechargerFacture('cmd-1', 'uid-1', res),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_OBJET_INTROUVABLE');
      return true;
    },
  );
  assert.equal(res.headersSent, false);
  assert.equal(res.destroyCalls.length, 0);
});

await verifierAsync('facture existante : 200 PDF %PDF sans destroy', async () => {
  const pdf = Buffer.from('%PDF-1.4 contenu-facture');
  const adapter = {
    ...adapterCreateInutilise(),
    async download() {
      return Readable.from([pdf]);
    },
  };
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes();
  const envoyee = await service.telechargerFacture('cmd-1', 'uid-1', res);
  assert.equal(envoyee, true);
  assert.equal(res.headersSent, true);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(
    String(res.headers['content-disposition'] || '').includes('FAC-2026-000001.pdf'),
    true,
  );
  assert.equal(res.chunks[0].subarray(0, 4).toString('latin1'), '%PDF');
  assert.equal(res.destroyCalls.length, 0);
  assert.equal(res.jsonBody, null);
});

await verifierAsync('flux close sans end : rejet STORAGE_FLUX_INTERROMPU', async () => {
  const adapter = {
    ...adapterCreateInutilise(),
    async download() {
      const flux = new Readable({ read() {} });
      process.nextTick(() => {
        flux.emit('close');
      });
      return flux;
    },
  };
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes();
  await assert.rejects(
    () => service.telechargerFacture('cmd-1', 'uid-1', res),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_FLUX_INTERROMPU');
      assert.equal(erreur.code, 'STORAGE_FLUX_INTERROMPU');
      return true;
    },
  );
  assert.equal(res.headersSent, false);
  assert.equal(res.destroyCalls.length, 0);
  assert.equal(res.jsonBody, null);
});

await verifierAsync('erreur apres debut PDF : destroy, pas de JSON, pas de succes', async () => {
  const pdf = Buffer.from('%PDF-1.4 contenu-facture');
  const adapter = {
    ...adapterCreateInutilise(),
    async download() {
      return Readable.from([pdf]);
    },
  };
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes({
    endImpl(data) {
      this.headersSent = true;
      if (data !== undefined) this.chunks.push(data);
      this.emit('error', new Error('ECONNRESET'));
    },
  });
  await assert.rejects(
    () => service.telechargerFacture('cmd-1', 'uid-1', res),
    (erreur) => {
      assert.equal(erreur.message, 'ECONNRESET');
      return true;
    },
  );
  assert.equal(res.headersSent, true);
  assert.equal(res.destroyCalls.length, 1);
  assert.equal(res.jsonBody, null);
});

await verifierAsync('reponse close avant finish : rejet, pas de succes', async () => {
  const pdf = Buffer.from('%PDF-1.4 contenu-facture');
  const adapter = {
    ...adapterCreateInutilise(),
    async download() {
      return Readable.from([pdf]);
    },
  };
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes({
    endImpl(data) {
      this.headersSent = true;
      if (data !== undefined) this.chunks.push(data);
      this.emit('close');
    },
  });
  await assert.rejects(
    () => service.telechargerFacture('cmd-1', 'uid-1', res),
    (erreur) => {
      assert.equal(erreur.message, 'STORAGE_REPONSE_INTERROMPUE');
      assert.equal(erreur.code, 'STORAGE_REPONSE_INTERROMPUE');
      return true;
    },
  );
  assert.equal(res.headersSent, true);
  assert.equal(res.jsonBody, null);
});

await verifierAsync('reponse close apres finish : succes normal', async () => {
  const pdf = Buffer.from('%PDF-1.4 contenu-facture');
  const adapter = {
    ...adapterCreateInutilise(),
    async download() {
      return Readable.from([pdf]);
    },
  };
  const service = creerServiceFactures({
    db: creerDbFacture(factureReady()),
    FieldValue: {},
    storageAdapter: adapter,
  });
  const res = creerRes({
    endImpl(data) {
      this.headersSent = true;
      if (data !== undefined) this.chunks.push(data);
      this.writableEnded = true;
      this.emit('finish');
      this.emit('close');
    },
  });
  const envoyee = await service.telechargerFacture('cmd-1', 'uid-1', res);
  assert.equal(envoyee, true);
  assert.equal(res.headersSent, true);
  assert.equal(res.destroyCalls.length, 0);
  assert.equal(res.jsonBody, null);
});

await verifierAsync('route client : objet absent HTTP 409 FACTURE_FICHIER_INTROUVABLE', async () => {
  const app = express();
  app.use(
    creerRouteurInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture() {
          const erreur = new Error('STORAGE_OBJET_INTROUVABLE');
          erreur.code = 'STORAGE_OBJET_INTROUVABLE';
          throw erreur;
        },
      },
      requireUser(req, _res, next) {
        req.uid = 'uid-1';
        next();
      },
      requireGenerationActive(_req, _res, next) {
        next();
      },
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/factures/cmd-1/telecharger`);
    const json = await reponse.json();
    assert.equal(reponse.status, 409);
    assert.equal(json.error, 'FACTURE_FICHIER_INTROUVABLE');
  });
});

await verifierAsync('route admin : objet absent HTTP 409 FACTURE_FICHIER_INTROUVABLE', async () => {
  const app = express();
  app.use(
    creerRouteurAdminInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture() {
          const erreur = new Error('STORAGE_OBJET_INTROUVABLE');
          erreur.code = 'STORAGE_OBJET_INTROUVABLE';
          throw erreur;
        },
      },
      requireAdmin(req, _res, next) {
        req.adminUid = 'admin-1';
        next();
      },
      async logAdminActionStrict() {},
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/admin/factures/cmd-1/telecharger`);
    const json = await reponse.json();
    assert.equal(reponse.status, 409);
    assert.equal(json.error, 'FACTURE_FICHIER_INTROUVABLE');
  });
});

await verifierAsync('route client : GCS 403 HTTP 503 STOCKAGE_ACCES_REFUSE', async () => {
  const app = express();
  app.use(
    creerRouteurInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture() {
          const erreur = new Error('STORAGE_ACCES_REFUSE');
          erreur.code = 'STORAGE_ACCES_REFUSE';
          throw erreur;
        },
      },
      requireUser(req, _res, next) {
        req.uid = 'uid-1';
        next();
      },
      requireGenerationActive(_req, _res, next) {
        next();
      },
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/factures/cmd-1/telecharger`);
    const json = await reponse.json();
    assert.equal(reponse.status, 503);
    assert.equal(json.error, 'STOCKAGE_ACCES_REFUSE');
  });
});

await verifierAsync('route client : GCS 5xx HTTP 503 STOCKAGE_INDISPONIBLE', async () => {
  const app = express();
  app.use(
    creerRouteurInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture() {
          const erreur = new Error('STORAGE_INDISPONIBLE');
          erreur.code = 'STORAGE_INDISPONIBLE';
          throw erreur;
        },
      },
      requireUser(req, _res, next) {
        req.uid = 'uid-1';
        next();
      },
      requireGenerationActive(_req, _res, next) {
        next();
      },
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/factures/cmd-1/telecharger`);
    const json = await reponse.json();
    assert.equal(reponse.status, 503);
    assert.equal(json.error, 'STOCKAGE_INDISPONIBLE');
  });
});

await verifierAsync('route client : STORAGE_FLUX_INTERROMPU HTTP 503 STOCKAGE_INDISPONIBLE', async () => {
  const app = express();
  app.use(
    creerRouteurInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture() {
          const erreur = new Error('STORAGE_FLUX_INTERROMPU');
          erreur.code = 'STORAGE_FLUX_INTERROMPU';
          throw erreur;
        },
      },
      requireUser(req, _res, next) {
        req.uid = 'uid-1';
        next();
      },
      requireGenerationActive(_req, _res, next) {
        next();
      },
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/factures/cmd-1/telecharger`);
    const json = await reponse.json();
    assert.equal(reponse.status, 503);
    assert.equal(json.error, 'STOCKAGE_INDISPONIBLE');
  });
});

await verifierAsync('route admin : STORAGE_FLUX_INTERROMPU HTTP 503 STOCKAGE_INDISPONIBLE', async () => {
  const app = express();
  app.use(
    creerRouteurAdminInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture() {
          const erreur = new Error('STORAGE_FLUX_INTERROMPU');
          erreur.code = 'STORAGE_FLUX_INTERROMPU';
          throw erreur;
        },
      },
      requireAdmin(req, _res, next) {
        req.adminUid = 'admin-1';
        next();
      },
      async logAdminActionStrict() {},
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/admin/factures/cmd-1/telecharger`);
    const json = await reponse.json();
    assert.equal(reponse.status, 503);
    assert.equal(json.error, 'STOCKAGE_INDISPONIBLE');
  });
});

await verifierAsync('route : pas de JSON si en-tetes deja envoyes', async () => {
  const app = express();
  app.use(
    creerRouteurInvoiceDownload({
      db: dbCommande(commandePayee),
      serviceFactures: {
        async assurerFacture() {
          return factureReady();
        },
        async telechargerFacture(_commandeId, _uid, res) {
          res.setHeader('Content-Type', 'application/pdf');
          res.end(Buffer.from('%PDF-1.4'));
          const erreur = new Error('STORAGE_OBJET_INTROUVABLE');
          erreur.code = 'STORAGE_OBJET_INTROUVABLE';
          throw erreur;
        },
      },
      requireUser(req, _res, next) {
        req.uid = 'uid-1';
        next();
      },
      requireGenerationActive(_req, _res, next) {
        next();
      },
    }),
  );
  await avecServeur(app, async (url) => {
    const reponse = await fetch(`${url}/factures/cmd-1/telecharger`);
    const buffer = Buffer.from(await reponse.arrayBuffer());
    const contentType = String(reponse.headers.get('content-type') || '');
    assert.equal(contentType.toLowerCase().includes('application/pdf'), true);
    assert.equal(buffer.subarray(0, 4).toString('latin1'), '%PDF');
    assert.equal(contentType.toLowerCase().includes('application/json'), false);
  });
});

await verifierAsync('route admin : payee expediee livree appellent assurerFacture', async () => {
  for (const statut of ['payée', 'expédiée', 'livrée']) {
    const compteur = { assurer: 0, telecharger: 0, audit: 0 };
    const reponse = await fetchAdminFacture(commandeAvecStatut(statut), {
      serviceFactures: serviceFactureCapturant(compteur),
      async logAdminActionStrict() {
        compteur.audit += 1;
      },
    });
    assert.equal(reponse.status, 200, `${statut} HTTP ${reponse.status}`);
    assert.equal(reponse.contentType.toLowerCase().includes('application/pdf'), true);
    assert.equal(reponse.buffer.subarray(0, 4).toString('latin1'), '%PDF');
    assert.equal(compteur.audit, 1, `${statut} audit=${compteur.audit}`);
    assert.equal(compteur.assurer, 1, `${statut} assurer=${compteur.assurer}`);
    assert.equal(compteur.telecharger, 1, `${statut} telecharger=${compteur.telecharger}`);
  }
});

await verifierAsync('route admin : statuts refuses sans assurerFacture ni audit', async () => {
  for (const statut of ['en_attente', 'annulée', 'inconnu', '']) {
    const compteur = { assurer: 0, telecharger: 0, audit: 0 };
    const reponse = await fetchAdminFacture(commandeAvecStatut(statut), {
      serviceFactures: serviceFactureCapturant(compteur),
      async logAdminActionStrict() {
        compteur.audit += 1;
      },
    });
    assert.equal(reponse.status, 409, `${statut || '(vide)'} HTTP ${reponse.status}`);
    assert.equal(reponse.json?.error, 'Commande non payée');
    assert.equal(compteur.audit, 0, `${statut || '(vide)'} audit=${compteur.audit}`);
    assert.equal(compteur.assurer, 0, `${statut || '(vide)'} assurer=${compteur.assurer}`);
    assert.equal(compteur.telecharger, 0);
  }
});

await verifierAsync('route admin : audit echoue bloque assurerFacture', async () => {
  const compteur = { assurer: 0, telecharger: 0 };
  const reponse = await fetchAdminFacture(commandeAvecStatut('expédiée'), {
    serviceFactures: serviceFactureCapturant(compteur),
    async logAdminActionStrict() {
      throw new Error('AUDIT_KO');
    },
  });
  assert.equal(reponse.status, 503);
  assert.equal(reponse.json?.error, 'Audit indisponible, action refusée');
  assert.equal(compteur.assurer, 0);
  assert.equal(compteur.telecharger, 0);
});

const reussis = resultats.filter((item) => item.ok).length;
const echecs = resultats.filter((item) => item.ok === false).length;
console.log('');
console.log(`Tests reussis : ${reussis}`);
console.log(`Tests echoues : ${echecs}`);
if (echecs > 0) {
  process.exitCode = 1;
}
