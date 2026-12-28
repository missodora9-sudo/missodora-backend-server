// Tests locaux des garde-fous staging.
// Aucun service distant n'est contacte.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const dossier = path.dirname(fileURLToPath(import.meta.url));
const {
  validerDemarrageStaging,
  validerScriptStaging,
  libelleEnvironnement,
  diagnosticProxyAutorise,
  construireDiagnosticProxy,
  evaluerDiagnosticProxy,
  verifierProjetAdminStaging,
  empreinteSha256,
  lireCertificat,
  EN_TETE_DIAGNOSTIC,
  CHEMIN_CERTIFICAT_PRODUCTION,
} = require('./stagingGuards.js');

const resultats = [];

function noter(nom, fn) {
  try {
    fn();
    resultats.push({ nom, ok: true });
    console.log(`OK   ${nom}`);
  } catch (error) {
    resultats.push({ nom, ok: false, detail: error.message });
    console.error(`ECHEC ${nom} — ${error.message}`);
  }
}

const dossierTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'missodora-staging-'));
const certStaging = path.join(dossierTemp, 'staging-firebase.json');
const certMauvais = path.join(dossierTemp, 'mauvais-firebase.json');
const certProduction = path.join(dossierTemp, 'production-firebase.json');

fs.writeFileSync(certStaging, JSON.stringify({
  type: 'service_account',
  project_id: 'missodora-staging-test',
  client_email: 'staging@example.invalid',
}));
fs.writeFileSync(certMauvais, JSON.stringify({
  type: 'service_account',
  project_id: 'autre-projet',
  client_email: 'autre@example.invalid',
}));
fs.writeFileSync(certProduction, JSON.stringify({
  type: 'service_account',
  project_id: 'missodora-c1ced',
  client_email: 'prod@example.invalid',
}));

const webhookStaging = 'whsec_staging_fictif_missodora';
const webhookProduction = 'whsec_production_fictif_missodora';
const hmacDiagnostic = 'hmac-staging-fictive-missodora-32';
const secretDiagnostic = 'diag-staging-fictive-missodora-32';

function envValide(extra = {}) {
  return {
    MISSODORA_ENV: 'staging',
    FIREBASE_PROJECT_ID: 'missodora-staging-test',
    GOOGLE_APPLICATION_CREDENTIALS: certStaging,
    GCS_BUCKET_NAME: 'missodora-staging-bucket',
    MISSODORA_GCS_BUCKET_PRODUCTION: 'missodora-production-bucket',
    STRIPE_SECRET_KEY: 'sk_test_missodora_staging_fictive',
    STRIPE_WEBHOOK_SECRET: webhookStaging,
    MISSODORA_WEBHOOK_SECRET_PRODUCTION_SHA256: empreinteSha256(webhookProduction),
    MISSODORA_STAGING_EMAIL: 'disabled',
    ...extra,
  };
}

function envScriptStaging(extra = {}) {
  const env = {
    ...process.env,
    MISSODORA_ENV: 'staging',
    FIREBASE_PROJECT_ID: 'missodora-staging-test',
    GCLOUD_PROJECT: '',
    GOOGLE_CLOUD_PROJECT: '',
    GOOGLE_APPLICATION_CREDENTIALS: certStaging,
    ...extra,
  };
  delete env.FIRESTORE_EMULATOR_HOST;
  delete env.FIREBASE_AUTH_EMULATOR_HOST;
  delete env.STRIPE_SECRET_KEY;
  delete env.STRIPE_WEBHOOK_SECRET;
  delete env.GCS_BUCKET_NAME;
  delete env.BREVO_API_KEY;
  return env;
}

function lancerFlashSale(env, args = []) {
  return spawnSync(process.execPath, ['scripts/flash-sale.js', ...args], {
    cwd: dossier,
    env,
    encoding: 'utf8',
    timeout: 8000,
  });
}

noter('1 staging sans project ID Firebase refuse', () => {
  const resultat = validerDemarrageStaging(envValide({ FIREBASE_PROJECT_ID: '' }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'FIREBASE_PROJECT_ID_MANQUANT');
});

noter('2 staging avec project ID de production refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    FIREBASE_PROJECT_ID: 'missodora-c1ced',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'FIREBASE_PROJECT_PRODUCTION');
});

noter('3 certificat Firebase de mauvais projet refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    GOOGLE_APPLICATION_CREDENTIALS: certMauvais,
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'FIREBASE_CERTIFICAT_MAUVAIS_PROJET');
});

noter('4 absence de certificat Firebase refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    GOOGLE_APPLICATION_CREDENTIALS: '',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'FIREBASE_CERTIFICAT_MANQUANT');
});

noter('5 bucket absent refuse', () => {
  const resultat = validerDemarrageStaging(envValide({ GCS_BUCKET_NAME: '' }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'GCS_BUCKET_MANQUANT');
});

noter('6 bucket de production refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    GCS_BUCKET_NAME: 'missodora-production-bucket',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'GCS_BUCKET_PRODUCTION');
});

noter('6b bucket production non declare refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    MISSODORA_GCS_BUCKET_PRODUCTION: '',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'GCS_BUCKET_PRODUCTION_NON_DECLARE');
});

noter('7 absence de cle Stripe refuse', () => {
  const resultat = validerDemarrageStaging(envValide({ STRIPE_SECRET_KEY: '' }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'STRIPE_CLE_MANQUANTE');
});

noter('8 cle sk_live_ refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    STRIPE_SECRET_KEY: 'sk_live_missodora_fictive',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'STRIPE_CLE_LIVE');
});

noter('9 cle sk_test_ acceptee sans appel reseau', () => {
  const resultat = validerDemarrageStaging(envValide());
  assert.equal(resultat.ok, true);
  assert.equal(resultat.projet, 'missodora-staging-test');
});

noter('10 secret webhook absent refuse', () => {
  const resultat = validerDemarrageStaging(envValide({ STRIPE_WEBHOOK_SECRET: '' }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'STRIPE_WEBHOOK_MANQUANT');
});

noter('10b secret webhook de production refuse', () => {
  const resultat = validerDemarrageStaging(envValide({
    STRIPE_WEBHOOK_SECRET: webhookProduction,
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'STRIPE_WEBHOOK_PRODUCTION');
});

noter('11 configuration Brevo de production : aucun envoi possible', () => {
  const resultat = validerDemarrageStaging(envValide({
    BREVO_API_KEY: 'brevo_fictive_production',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'BREVO_CLE_INTERDITE');
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  assert.match(source, /brevoConfigured\s*=\s*!isIsolatedTest\s*&&\s*!isStaging\s*&&\s*!!process\.env\.BREVO_API_KEY/);
});

noter('12 /health staging : libelle STAGING', () => {
  assert.equal(libelleEnvironnement({ MISSODORA_ENV: 'staging' }), 'STAGING');
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  assert.match(source, /environment: libelleEnvironnement\(process\.env\)/);
  assert.equal(source.includes("environment: isIsolatedTest ? 'TEST ISOLÉ' : 'PRODUCTION'"), false);
});

noter('13 mode test local inchange', () => {
  assert.equal(libelleEnvironnement({ MISSODORA_ENV: 'test' }), 'TEST ISOLÉ');
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  assert.match(source, /FIRESTORE_EMULATOR_HOST\s*!==\s*["']127\.0\.0\.1:8180["']/);
  assert.match(source, /FIREBASE_AUTH_EMULATOR_HOST\s*!==\s*["']127\.0\.0\.1:9199["']/);
  assert.match(source, /projectId:\s*["']demo-no-project["']/);
  assert.match(source, /isIsolatedTest\s*\?\s*["']127\.0\.0\.1["']\s*:\s*["']0\.0\.0\.0["']/);
});

noter('14 mode production : gardes staging inactives', () => {
  assert.equal(libelleEnvironnement({}), 'PRODUCTION');
  assert.equal(diagnosticProxyAutorise({ MISSODORA_ENV: 'production', MISSODORA_STAGING_PROXY_DIAG: '1' }), false);
  assert.equal(diagnosticProxyAutorise({ MISSODORA_STAGING_PROXY_DIAG: '1' }), false);
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  assert.match(source, /GOOGLE_APPLICATION_CREDENTIALS \|\|/);
  assert.match(source, /missodora-c1ced-firebase-adminsdk-fbsvc-6713db9fbe\.json/);
  assert.match(source, /if \(isStaging\) \{\s*stagingValidation = validerDemarrageStaging/);
});

noter('diagnostic proxy desactive par defaut et sans IP brute', () => {
  assert.equal(diagnosticProxyAutorise({ MISSODORA_ENV: 'staging' }), false);
  assert.equal(diagnosticProxyAutorise({
    MISSODORA_ENV: 'staging',
    MISSODORA_STAGING_PROXY_DIAG: '1',
  }), true);
  const diagnostic = construireDiagnosticProxy({
    remoteAddress: '203.0.113.10',
    headers: {
      'x-forwarded-for': '203.0.113.10, 10.0.0.1',
      'cf-connecting-ip': '203.0.113.10',
    },
    hmacKey: hmacDiagnostic,
  });
  const serialise = JSON.stringify(diagnostic);
  assert.equal(serialise.includes('203.0.113.10'), false);
  assert.equal(serialise.includes('10.0.0.1'), false);
  assert.equal(diagnostic.famille, 'ipv4');
  assert.equal(diagnostic.classification, 'publique');
  assert.equal(diagnostic.nombreElementsXForwardedFor, 2);
  assert.equal(diagnostic.enTetesPresents.xForwardedFor, true);
  assert.equal(typeof diagnostic.empreinteHmac, 'string');
  assert.equal(diagnostic.empreinteHmac.length, 64);
});

noter('certificat production refuse meme avec projet staging declare', () => {
  const resultat = validerDemarrageStaging(envValide({
    GOOGLE_APPLICATION_CREDENTIALS: certProduction,
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'FIREBASE_CERTIFICAT_MAUVAIS_PROJET');
});

noter('emulateur local interdit en staging', () => {
  const resultat = validerDemarrageStaging(envValide({
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8180',
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'EMULATEUR_INTERDIT');
});

noter('demarrage serveur staging sans projet refuse localement', () => {
  const env = {
    ...process.env,
    MISSODORA_ENV: 'staging',
    FIREBASE_PROJECT_ID: '',
    GCLOUD_PROJECT: '',
    GOOGLE_CLOUD_PROJECT: '',
  };
  delete env.FIRESTORE_EMULATOR_HOST;
  delete env.FIREBASE_AUTH_EMULATOR_HOST;
  const execution = spawnSync(process.execPath, ['server.js'], {
    cwd: dossier,
    env,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.notEqual(execution.status, 0);
  const sortie = `${execution.stdout || ''}${execution.stderr || ''}`;
  assert.match(sortie, /DEMARRAGE_REFUSE_STAGING/);
  assert.equal(sortie.includes('sk_live_'), false);
  assert.equal(sortie.includes('sk_test_'), false);
});

noter('script flash : MISSODORA_ENV staging avec espace utilise les gardes', () => {
  const env = envScriptStaging({
    MISSODORA_ENV: 'staging ',
    GOOGLE_APPLICATION_CREDENTIALS: '',
  });
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  const execution = lancerFlashSale(env, ['status']);
  assert.notEqual(execution.status, 0);
  const sortie = `${execution.stdout || ''}${execution.stderr || ''}`;
  assert.match(sortie, /DEMARRAGE_REFUSE_STAGING/);
  assert.match(sortie, /FIREBASE_CERTIFICAT_MANQUANT/);
  assert.equal(sortie.includes('serviceAccountKey.json'), false);
  assert.equal(sortie.includes('missodora-c1ced-firebase-adminsdk'), false);
});

noter('script flash staging : aucun repli vers le certificat de production', () => {
  const envChemin = envScriptStaging({
    GOOGLE_APPLICATION_CREDENTIALS: CHEMIN_CERTIFICAT_PRODUCTION,
  });
  const executionChemin = lancerFlashSale(envChemin, ['status']);
  assert.notEqual(executionChemin.status, 0);
  const sortieChemin = `${executionChemin.stdout || ''}${executionChemin.stderr || ''}`;
  assert.match(sortieChemin, /FIREBASE_CERTIFICAT_PRODUCTION/);

  const envCert = envScriptStaging({
    GOOGLE_APPLICATION_CREDENTIALS: certProduction,
  });
  const executionCert = lancerFlashSale(envCert, ['status']);
  assert.notEqual(executionCert.status, 0);
  const sortieCert = `${executionCert.stdout || ''}${executionCert.stderr || ''}`;
  assert.match(sortieCert, /FIREBASE_CERTIFICAT_MAUVAIS_PROJET/);
});

noter('script flash staging : Stripe absent ne bloque pas les gardes Firebase', () => {
  const resultat = validerScriptStaging(envScriptStaging());
  assert.equal(resultat.ok, true);
  assert.equal(resultat.staging, true);
  assert.equal(resultat.projet, 'missodora-staging-test');
  const execution = lancerFlashSale(envScriptStaging(), ['status']);
  const sortie = `${execution.stdout || ''}${execution.stderr || ''}`;
  assert.equal(sortie.includes('STRIPE_CLE_MANQUANTE'), false);
  assert.equal(sortie.includes('STRIPE_WEBHOOK_MANQUANT'), false);
  assert.equal(sortie.includes('GCS_BUCKET_MANQUANT'), false);
});

noter('projet Firebase Admin initialise incorrect refuse', () => {
  const manquant = verifierProjetAdminStaging('missodora-staging-test', '');
  assert.equal(manquant.ok, false);
  assert.equal(manquant.code, 'FIREBASE_ADMIN_PROJET_INCORRECT');
  const autre = verifierProjetAdminStaging('missodora-staging-test', 'autre-projet');
  assert.equal(autre.ok, false);
  assert.equal(autre.code, 'FIREBASE_ADMIN_PROJET_INCORRECT');
  const production = verifierProjetAdminStaging('missodora-staging-test', 'missodora-c1ced');
  assert.equal(production.ok, false);
  assert.equal(production.code, 'FIREBASE_PROJECT_PRODUCTION');
  const ok = verifierProjetAdminStaging('missodora-staging-test', 'missodora-staging-test');
  assert.equal(ok.ok, true);
  const sourceServeur = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const sourceScript = fs.readFileSync(path.join(dossier, 'scripts/flash-sale.js'), 'utf8');
  assert.match(sourceServeur, /verifierProjetAdminStaging/);
  assert.match(sourceServeur, /getApp\(\)\.options\.projectId/);
  assert.match(sourceScript, /estStaging\(process\.env\)/);
  assert.match(sourceScript, /getApp\(\)\.options/);
  assert.match(sourceScript, /verifierProjetAdminStaging/);
  assert.equal(sourceScript.includes("process.env.MISSODORA_ENV === 'staging'"), false);
});

noter('staging diagnostic active sans secret refuse le demarrage', () => {
  const resultat = validerDemarrageStaging(envValide({
    MISSODORA_STAGING_PROXY_DIAG: '1',
    MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
  }));
  assert.equal(resultat.ok, false);
  assert.equal(resultat.code, 'DIAGNOSTIC_SECRET_MANQUANT');
});

noter('diagnostic sans activation : 404', () => {
  const resultat = evaluerDiagnosticProxy({
    env: envValide({
      MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
      MISSODORA_STAGING_PROXY_DIAG_SECRET: secretDiagnostic,
    }),
    remoteAddress: '203.0.113.10',
    headers: { [EN_TETE_DIAGNOSTIC]: secretDiagnostic },
  });
  assert.equal(resultat.status, 404);
});

noter('diagnostic avec secret incorrect : 401', () => {
  const resultat = evaluerDiagnosticProxy({
    env: envValide({
      MISSODORA_STAGING_PROXY_DIAG: '1',
      MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
      MISSODORA_STAGING_PROXY_DIAG_SECRET: secretDiagnostic,
    }),
    remoteAddress: '203.0.113.10',
    headers: { [EN_TETE_DIAGNOSTIC]: 'diag-staging-fictive-missodora-XX' },
  });
  assert.equal(resultat.status, 401);
  const serialise = JSON.stringify(resultat.body);
  assert.equal(serialise.includes(secretDiagnostic), false);
  assert.equal(serialise.includes('203.0.113.10'), false);
});

noter('diagnostic avec secret correct : 200 sans IP ni secret', () => {
  const resultat = evaluerDiagnosticProxy({
    env: envValide({
      MISSODORA_STAGING_PROXY_DIAG: '1',
      MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
      MISSODORA_STAGING_PROXY_DIAG_SECRET: secretDiagnostic,
    }),
    remoteAddress: '203.0.113.10',
    headers: {
      [EN_TETE_DIAGNOSTIC]: secretDiagnostic,
      'x-forwarded-for': '203.0.113.10, 10.0.0.1',
      'cf-connecting-ip': '203.0.113.10',
    },
  });
  assert.equal(resultat.status, 200);
  const serialise = JSON.stringify(resultat.body);
  assert.equal(serialise.includes('203.0.113.10'), false);
  assert.equal(serialise.includes('10.0.0.1'), false);
  assert.equal(serialise.includes(secretDiagnostic), false);
  assert.equal(serialise.includes(hmacDiagnostic), false);
  assert.equal(resultat.body.classification, 'publique');
});

noter('diagnostic inaccessible en production', () => {
  const resultat = evaluerDiagnosticProxy({
    env: {
      MISSODORA_ENV: 'production',
      MISSODORA_STAGING_PROXY_DIAG: '1',
      MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
      MISSODORA_STAGING_PROXY_DIAG_SECRET: secretDiagnostic,
    },
    remoteAddress: '203.0.113.10',
    headers: { [EN_TETE_DIAGNOSTIC]: secretDiagnostic },
  });
  assert.equal(resultat.status, 404);
});

noter('diagnostic inaccessible en test', () => {
  const resultat = evaluerDiagnosticProxy({
    env: {
      MISSODORA_ENV: 'test',
      MISSODORA_STAGING_PROXY_DIAG: '1',
      MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
      MISSODORA_STAGING_PROXY_DIAG_SECRET: secretDiagnostic,
    },
    remoteAddress: '127.0.0.1',
    headers: { [EN_TETE_DIAGNOSTIC]: secretDiagnostic },
  });
  assert.equal(resultat.status, 404);
});

noter('secret diagnostic dans l URL ignore', () => {
  const resultat = evaluerDiagnosticProxy({
    env: envValide({
      MISSODORA_STAGING_PROXY_DIAG: '1',
      MISSODORA_STAGING_PROXY_HMAC_KEY: hmacDiagnostic,
      MISSODORA_STAGING_PROXY_DIAG_SECRET: secretDiagnostic,
    }),
    remoteAddress: '203.0.113.10',
    headers: {},
  });
  assert.equal(resultat.status, 401);
});

noter('Stripe et webhook normalises a l usage', () => {
  const resultat = validerDemarrageStaging(envValide({
    STRIPE_SECRET_KEY: '  sk_test_missodora_staging_fictive  ',
    STRIPE_WEBHOOK_SECRET: `  ${webhookStaging}  `,
  }));
  assert.equal(resultat.ok, true);
  assert.equal(resultat.stripeKey, 'sk_test_missodora_staging_fictive');
  assert.equal(resultat.webhook, webhookStaging);
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  const sourceStripe = fs.readFileSync(path.join(dossier, 'services/stripeService.js'), 'utf8');
  assert.match(sourceStripe, /stripe = Stripe\(stagingValidation\.stripeKey\)/);
  assert.match(sourceStripe, /stagingValidation\.webhook/);
  assert.match(source, /secretWebhookStripe/);
  const initStagingParCleEnv = /if \(isStaging\) \{\s*stripe = Stripe\(process\.env\.STRIPE_SECRET_KEY\);/;
  assert.equal(initStagingParCleEnv.test(source), false);
  assert.equal(initStagingParCleEnv.test(sourceStripe), false);
});

noter('certificat staging lu une seule fois', () => {
  let lectures = 0;
  const resultat = validerDemarrageStaging(envValide(), {
    lireCertificat: (chemin) => {
      lectures += 1;
      return lireCertificat(chemin);
    },
  });
  assert.equal(resultat.ok, true);
  assert.equal(lectures, 1);
  assert.equal(resultat.certificat.project_id, 'missodora-staging-test');
  const source = fs.readFileSync(path.join(dossier, 'server.js'), 'utf8');
  assert.match(source, /const serviceAccount = stagingValidation\.certificat/);
  const debutStaging = source.indexOf('} else if (isStaging) {');
  const finStaging = source.indexOf('} else {', debutStaging);
  const blocStaging = source.slice(debutStaging, finStaging);
  assert.equal(blocStaging.includes('readFileSync'), false);
});

fs.rmSync(dossierTemp, { recursive: true, force: true });

const echecs = resultats.filter((item) => !item.ok);
console.log(`RESULTAT ${resultats.length - echecs.length}/${resultats.length}`);
if (echecs.length > 0) process.exit(1);
