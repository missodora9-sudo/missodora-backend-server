'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');

const PROJET_FIREBASE_PRODUCTION = 'missodora-c1ced';
const CHEMIN_CERTIFICAT_PRODUCTION =
  '/etc/secrets/missodora-c1ced-firebase-adminsdk-fbsvc-6713db9fbe.json';
const EN_TETE_DIAGNOSTIC = 'x-missodora-staging-diag-secret';
const LONGUEUR_MIN_SECRET_DIAGNOSTIC = 32;

function texte(valeur) {
  return typeof valeur === 'string' ? valeur.trim() : '';
}

function empreinteSha256(valeur) {
  return crypto.createHash('sha256').update(String(valeur), 'utf8').digest('hex');
}

function environnementMissodora(env = process.env) {
  return texte(env.MISSODORA_ENV);
}

function estStaging(env = process.env) {
  return environnementMissodora(env) === 'staging';
}

function estTestIsole(env = process.env) {
  return environnementMissodora(env) === 'test';
}

function libelleEnvironnement(env = process.env) {
  if (estTestIsole(env)) return 'TEST ISOLÉ';
  if (estStaging(env)) return 'STAGING';
  return 'PRODUCTION';
}

function projetFirebaseExplicite(env = process.env) {
  const ids = [
    texte(env.FIREBASE_PROJECT_ID),
    texte(env.GCLOUD_PROJECT),
    texte(env.GOOGLE_CLOUD_PROJECT),
  ].filter(Boolean);
  if (ids.length === 0) return '';
  if (ids.some((id) => id !== ids[0])) return '';
  return ids[0];
}

function lireCertificat(chemin, lireFichier = fs.readFileSync) {
  const brut = lireFichier(chemin, 'utf8');
  const certificat = JSON.parse(brut);
  if (!certificat || typeof certificat !== 'object' || Array.isArray(certificat)) {
    throw new Error('CERTIFICAT_INVALIDE');
  }
  return certificat;
}

function classerAdresse(adresse) {
  const valeur = texte(adresse).replace(/^::ffff:/i, '');
  if (!valeur) return 'inconnue';
  if (valeur === '127.0.0.1' || valeur === '::1' || valeur.toLowerCase() === 'localhost') {
    return 'loopback';
  }
  const famille = net.isIP(valeur);
  if (famille === 4) {
    const parties = valeur.split('.').map((n) => Number(n));
    if (parties[0] === 10) return 'privee';
    if (parties[0] === 192 && parties[1] === 168) return 'privee';
    if (parties[0] === 172 && parties[1] >= 16 && parties[1] <= 31) return 'privee';
    if (parties[0] === 169 && parties[1] === 254) return 'privee';
    return 'publique';
  }
  if (famille === 6) {
    const normalisee = valeur.toLowerCase();
    if (normalisee.startsWith('fc') || normalisee.startsWith('fd') || normalisee.startsWith('fe80:')) {
      return 'privee';
    }
    return 'publique';
  }
  return 'inconnue';
}

function familleAdresse(adresse) {
  const valeur = texte(adresse).replace(/^::ffff:/i, '');
  const famille = net.isIP(valeur);
  if (famille === 4) return 'ipv4';
  if (famille === 6) return 'ipv6';
  return 'inconnue';
}

function compterElementsForwarded(valeur) {
  if (typeof valeur !== 'string' || !valeur.trim()) return 0;
  return valeur.split(',').map((partie) => partie.trim()).filter(Boolean).length;
}

function diagnosticProxyAutorise(env = process.env) {
  return estStaging(env) && texte(env.MISSODORA_STAGING_PROXY_DIAG) === '1';
}

function secretDiagnosticAssezLong(valeur) {
  return texte(valeur).length >= LONGUEUR_MIN_SECRET_DIAGNOSTIC;
}

function comparerSecretsTempsConstant(fourni, attendu) {
  const a = texte(fourni);
  const b = texte(attendu);
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  const tamponA = Buffer.from(a, 'utf8');
  const tamponB = Buffer.from(b, 'utf8');
  if (tamponA.length !== tamponB.length) return false;
  return crypto.timingSafeEqual(tamponA, tamponB);
}

function extraireSecretDiagnosticDepuisEnTetes(headers = {}) {
  if (!headers || typeof headers !== 'object') return '';
  const direct = headers[EN_TETE_DIAGNOSTIC];
  if (typeof direct === 'string') return direct;
  const alternatif = headers['X-Missodora-Staging-Diag-Secret'];
  if (typeof alternatif === 'string') return alternatif;
  return '';
}

function construireDiagnosticProxy({
  remoteAddress,
  headers = {},
  hmacKey,
}) {
  const adresse = texte(remoteAddress);
  const cle = texte(hmacKey);
  if (!cle) {
    throw new Error('DIAGNOSTIC_HMAC_MANQUANT');
  }
  const hmac = crypto.createHmac('sha256', cle).update(adresse || 'inconnu', 'utf8').digest('hex');
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '';
  return {
    famille: familleAdresse(adresse),
    classification: classerAdresse(adresse),
    empreinteHmac: hmac,
    enTetesPresents: {
      xForwardedFor: Boolean(texte(forwarded) || headers['x-forwarded-for'] || headers['X-Forwarded-For']),
      cfConnectingIp: Boolean(headers['cf-connecting-ip'] || headers['CF-Connecting-IP']),
      trueClientIp: Boolean(headers['true-client-ip'] || headers['True-Client-IP']),
      cfRay: Boolean(headers['cf-ray'] || headers['CF-Ray']),
    },
    nombreElementsXForwardedFor: compterElementsForwarded(
      typeof forwarded === 'string' ? forwarded : '',
    ),
  };
}

function evaluerDiagnosticProxy({
  env = process.env,
  remoteAddress,
  headers = {},
} = {}) {
  if (!diagnosticProxyAutorise(env)) {
    return { status: 404, body: { error: 'Introuvable' } };
  }

  const secretAttendu = texte(env.MISSODORA_STAGING_PROXY_DIAG_SECRET);
  const secretFourni = extraireSecretDiagnosticDepuisEnTetes(headers);
  if (
    !secretDiagnosticAssezLong(secretAttendu) ||
    !comparerSecretsTempsConstant(secretFourni, secretAttendu)
  ) {
    return { status: 401, body: { error: 'Non autorise' } };
  }

  try {
    const diagnostic = construireDiagnosticProxy({
      remoteAddress,
      headers,
      hmacKey: env.MISSODORA_STAGING_PROXY_HMAC_KEY,
    });
    return { status: 200, body: diagnostic };
  } catch {
    return { status: 503, body: { error: 'Diagnostic indisponible' } };
  }
}

function verifierProjetAdminStaging(projetDeclare, projetAdmin) {
  const declare = texte(projetDeclare);
  const admin = texte(projetAdmin);
  if (!declare) {
    return {
      ok: false,
      code: 'FIREBASE_PROJECT_ID_MANQUANT',
    };
  }
  if (declare === PROJET_FIREBASE_PRODUCTION || admin === PROJET_FIREBASE_PRODUCTION) {
    return {
      ok: false,
      code: 'FIREBASE_PROJECT_PRODUCTION',
    };
  }
  if (!admin || admin !== declare) {
    return {
      ok: false,
      code: 'FIREBASE_ADMIN_PROJET_INCORRECT',
    };
  }
  return { ok: true, projet: admin };
}

function validerIdentiteFirebaseStaging(env = process.env, options = {}) {
  const existe = options.existe || fs.existsSync;
  const lire = options.lireCertificat || ((chemin) => lireCertificat(chemin));

  if (!estStaging(env)) {
    return { ok: false, code: 'ENV_NON_STAGING', message: 'MISSODORA_ENV doit valoir staging.' };
  }

  if (texte(env.FIRESTORE_EMULATOR_HOST) || texte(env.FIREBASE_AUTH_EMULATOR_HOST)) {
    return {
      ok: false,
      code: 'EMULATEUR_INTERDIT',
      message: 'Le mode staging refuse tout emulateur local.',
    };
  }

  const projet = projetFirebaseExplicite(env);
  if (!projet) {
    return {
      ok: false,
      code: 'FIREBASE_PROJECT_ID_MANQUANT',
      message: 'Identifiant de projet Firebase staging obligatoire.',
    };
  }
  if (projet === PROJET_FIREBASE_PRODUCTION) {
    return {
      ok: false,
      code: 'FIREBASE_PROJECT_PRODUCTION',
      message: 'Le projet Firebase de production est interdit en staging.',
    };
  }

  const cheminCertificat = texte(env.GOOGLE_APPLICATION_CREDENTIALS);
  if (!cheminCertificat) {
    return {
      ok: false,
      code: 'FIREBASE_CERTIFICAT_MANQUANT',
      message: 'Compte de service Firebase staging obligatoire.',
    };
  }
  if (cheminCertificat.replace(/\\/g, '/') === CHEMIN_CERTIFICAT_PRODUCTION) {
    return {
      ok: false,
      code: 'FIREBASE_CERTIFICAT_PRODUCTION',
      message: 'Le certificat Firebase de production est interdit en staging.',
    };
  }
  if (!existe(cheminCertificat)) {
    return {
      ok: false,
      code: 'FIREBASE_CERTIFICAT_INTROUVABLE',
      message: 'Compte de service Firebase staging introuvable.',
    };
  }

  let certificat;
  try {
    certificat = lire(cheminCertificat);
  } catch {
    return {
      ok: false,
      code: 'FIREBASE_CERTIFICAT_INVALIDE',
      message: 'Compte de service Firebase staging illisible.',
    };
  }
  const projetCertificat = texte(certificat.project_id);
  if (!projetCertificat || projetCertificat !== projet) {
    return {
      ok: false,
      code: 'FIREBASE_CERTIFICAT_MAUVAIS_PROJET',
      message: 'Le project_id du certificat ne correspond pas au projet staging.',
    };
  }
  if (projetCertificat === PROJET_FIREBASE_PRODUCTION) {
    return {
      ok: false,
      code: 'FIREBASE_CERTIFICAT_PRODUCTION',
      message: 'Le certificat Firebase de production est interdit en staging.',
    };
  }

  return {
    ok: true,
    projet,
    cheminCertificat,
    certificat,
  };
}

function validerDemarrageStaging(env = process.env, options = {}) {
  const identite = validerIdentiteFirebaseStaging(env, options);
  if (!identite.ok) return identite;

  const bucket = texte(env.GCS_BUCKET_NAME);
  if (!bucket) {
    return {
      ok: false,
      code: 'GCS_BUCKET_MANQUANT',
      message: 'GCS_BUCKET_NAME staging obligatoire.',
    };
  }
  const bucketProduction = texte(env.MISSODORA_GCS_BUCKET_PRODUCTION);
  if (!bucketProduction) {
    return {
      ok: false,
      code: 'GCS_BUCKET_PRODUCTION_NON_DECLARE',
      message: 'Identite du bucket de production a declarer explicitement avant staging.',
    };
  }
  if (bucket === bucketProduction) {
    return {
      ok: false,
      code: 'GCS_BUCKET_PRODUCTION',
      message: 'Le bucket de production est interdit en staging.',
    };
  }

  const stripeKey = texte(env.STRIPE_SECRET_KEY);
  if (!stripeKey) {
    return {
      ok: false,
      code: 'STRIPE_CLE_MANQUANTE',
      message: 'STRIPE_SECRET_KEY staging obligatoire.',
    };
  }
  if (stripeKey.startsWith('sk_live_')) {
    return {
      ok: false,
      code: 'STRIPE_CLE_LIVE',
      message: 'Une cle Stripe live est refusee en staging.',
    };
  }
  if (!stripeKey.startsWith('sk_test_')) {
    return {
      ok: false,
      code: 'STRIPE_CLE_NON_TEST',
      message: 'Seule une cle Stripe sk_test_ est acceptee en staging.',
    };
  }
  if (texte(env.MISSODORA_STRIPE_SIMULE) === 'emulator') {
    return {
      ok: false,
      code: 'STRIPE_SIMULATEUR_INTERDIT',
      message: 'Le simulateur Stripe memoire est reserve au mode test local.',
    };
  }

  const webhook = texte(env.STRIPE_WEBHOOK_SECRET);
  if (!webhook) {
    return {
      ok: false,
      code: 'STRIPE_WEBHOOK_MANQUANT',
      message: 'STRIPE_WEBHOOK_SECRET staging obligatoire.',
    };
  }
  if (!webhook.startsWith('whsec_')) {
    return {
      ok: false,
      code: 'STRIPE_WEBHOOK_INVALIDE',
      message: 'Secret webhook staging invalide.',
    };
  }
  const empreinteProduction = texte(env.MISSODORA_WEBHOOK_SECRET_PRODUCTION_SHA256).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(empreinteProduction)) {
    return {
      ok: false,
      code: 'STRIPE_WEBHOOK_PRODUCTION_NON_PROUVE',
      message: 'Empreinte du secret webhook de production obligatoire pour prouver la distinction.',
    };
  }
  if (empreinteSha256(webhook) === empreinteProduction) {
    return {
      ok: false,
      code: 'STRIPE_WEBHOOK_PRODUCTION',
      message: 'Le secret webhook de production est interdit en staging.',
    };
  }

  if (texte(env.BREVO_API_KEY)) {
    return {
      ok: false,
      code: 'BREVO_CLE_INTERDITE',
      message: 'Aucune cle Brevo ne doit etre fournie en staging.',
    };
  }
  if (texte(env.MISSODORA_STAGING_EMAIL) !== 'disabled') {
    return {
      ok: false,
      code: 'BREVO_NON_DESACTIVE',
      message: 'MISSODORA_STAGING_EMAIL doit valoir disabled.',
    };
  }

  let hmacKey = '';
  let diagnosticSecret = '';
  if (diagnosticProxyAutorise(env)) {
    hmacKey = texte(env.MISSODORA_STAGING_PROXY_HMAC_KEY);
    if (!hmacKey) {
      return {
        ok: false,
        code: 'DIAGNOSTIC_HMAC_MANQUANT',
        message: 'Cle HMAC staging obligatoire pour le diagnostic proxy.',
      };
    }
    if (!secretDiagnosticAssezLong(hmacKey)) {
      return {
        ok: false,
        code: 'DIAGNOSTIC_HMAC_TROP_COURT',
        message: 'Cle HMAC staging trop courte pour le diagnostic proxy.',
      };
    }
    diagnosticSecret = texte(env.MISSODORA_STAGING_PROXY_DIAG_SECRET);
    if (!diagnosticSecret) {
      return {
        ok: false,
        code: 'DIAGNOSTIC_SECRET_MANQUANT',
        message: 'Secret diagnostic staging obligatoire.',
      };
    }
    if (!secretDiagnosticAssezLong(diagnosticSecret)) {
      return {
        ok: false,
        code: 'DIAGNOSTIC_SECRET_TROP_COURT',
        message: 'Secret diagnostic staging trop court.',
      };
    }
    if (
      diagnosticSecret === hmacKey ||
      diagnosticSecret === stripeKey ||
      diagnosticSecret === webhook
    ) {
      return {
        ok: false,
        code: 'DIAGNOSTIC_SECRET_NON_DISTINCT',
        message: 'Le secret diagnostic staging doit etre distinct des autres secrets.',
      };
    }
  }

  return {
    ok: true,
    projet: identite.projet,
    cheminCertificat: identite.cheminCertificat,
    certificat: identite.certificat,
    bucket,
    stripeKey,
    webhook,
    hmacKey,
    diagnosticSecret,
  };
}

function validerScriptStaging(env = process.env, options = {}) {
  if (!estStaging(env)) {
    return { ok: true, staging: false };
  }
  const resultat = validerIdentiteFirebaseStaging(env, options);
  return { ...resultat, staging: true };
}

module.exports = {
  PROJET_FIREBASE_PRODUCTION,
  CHEMIN_CERTIFICAT_PRODUCTION,
  EN_TETE_DIAGNOSTIC,
  LONGUEUR_MIN_SECRET_DIAGNOSTIC,
  empreinteSha256,
  environnementMissodora,
  estStaging,
  estTestIsole,
  libelleEnvironnement,
  projetFirebaseExplicite,
  lireCertificat,
  classerAdresse,
  familleAdresse,
  diagnosticProxyAutorise,
  comparerSecretsTempsConstant,
  extraireSecretDiagnosticDepuisEnTetes,
  construireDiagnosticProxy,
  evaluerDiagnosticProxy,
  verifierProjetAdminStaging,
  validerIdentiteFirebaseStaging,
  validerDemarrageStaging,
  validerScriptStaging,
};
