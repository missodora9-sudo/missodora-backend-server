
const { Storage } = require('@google-cloud/storage');
const { Readable } = require('stream');

function extraireCodeHttp(erreur) {
  if (!erreur || typeof erreur !== 'object') {
    return null;
  }

  const candidats = [erreur.code, erreur.status, erreur.statusCode];
  for (const candidat of candidats) {
    const code = Number(candidat);
    if (Number.isInteger(code) && code >= 100 && code <= 599) {
      return code;
    }
  }

  return null;
}

function erreurStockage(code) {
  const erreur = new Error(code);
  erreur.code = code;
  return erreur;
}

function classerErreurLectureGcs(erreur) {
  const codeHttp = extraireCodeHttp(erreur);
  const message = String((erreur && erreur.message) || '');

  if (codeHttp === 404) {
    return erreurStockage('STORAGE_OBJET_INTROUVABLE');
  }

  if (codeHttp === 403) {
    return erreurStockage('STORAGE_ACCES_REFUSE');
  }

  if (codeHttp === 429 || (codeHttp >= 500 && codeHttp <= 599)) {
    return erreurStockage('STORAGE_INDISPONIBLE');
  }

  if (codeHttp == null && /No such object/i.test(message)) {
    return erreurStockage('STORAGE_OBJET_INTROUVABLE');
  }

  if (
    message === 'STORAGE_OBJET_INTROUVABLE' ||
    message === 'STORAGE_ACCES_REFUSE' ||
    message === 'STORAGE_INDISPONIBLE'
  ) {
    return erreurStockage(message);
  }

  return erreur instanceof Error ? erreur : new Error(String(erreur));
}

function creerStorageAdapterGCS({
  bucketName,
  keyFilename = null,
  isIsolatedTest = false,
  bucket: bucketInjecte = null,
}) {
  if (isIsolatedTest) {
    throw new Error('GCS_DESACTIVE_DANS_LES_TESTS');
  }

  if (!bucketName || typeof bucketName !== 'string') {
    throw new Error('GCS_BUCKET_NAME_MANQUANT');
  }

  let bucket = bucketInjecte;

  if (!bucket) {
    const storage = new Storage(
      keyFilename ? { keyFilename } : {}
    );
    bucket = storage.bucket(bucketName);
  }

  function validerObjectName(objectName) {
    if (
      typeof objectName !== 'string' ||
      !objectName.startsWith('factures/') ||
      objectName.includes('\\') ||
      objectName.split('/').some(part =>
        !part || part === '.' || part === '..'
      )
    ) {
      throw new Error('GCS_OBJECT_NAME_INVALIDE');
    }

    return objectName;
  }

  async function create({
    fileName,
    contentType,
    data,
    year,
    metadata = {},
  }) {
    if (
      typeof fileName !== 'string' ||
      !fileName ||
      fileName !== fileName.split(/[\\/]/).pop() ||
      !Buffer.isBuffer(data) ||
      !Number.isInteger(Number(year)) ||
      Number(year) < 2000 ||
      Number(year) > 9999
    ) {
      throw new Error('GCS_DONNEES_FICHIER_INVALIDES');
    }

    if (contentType !== 'application/pdf') {
      throw new Error('GCS_TYPE_FICHIER_NON_AUTORISE');
    }

    const objectName = validerObjectName(
      `factures/${Number(year)}/${fileName}`
    );

    const fichier = bucket.file(objectName);

    const metadataPersonnalisee = {};

    for (const [cle, valeur] of Object.entries(metadata)) {
      if (
        typeof cle === 'string' &&
        typeof valeur !== 'object' &&
        valeur !== undefined &&
        valeur !== null
      ) {
        metadataPersonnalisee[cle] = String(valeur);
      }
    }

    const fluxEcriture = fichier.createWriteStream({
      resumable: false,
      preconditionOpts: {
        ifGenerationMatch: 0,
      },
      metadata: {
        contentType: 'application/pdf',
        metadata: metadataPersonnalisee,
      },
    });

    await new Promise((resolve, reject) => {
      fluxEcriture.once('finish', resolve);
      fluxEcriture.once('error', reject);

      Readable.from([data])
        .once('error', reject)
        .pipe(fluxEcriture);
    });

    return {
      id: objectName,
      name: fileName,
    };
  }

  async function download(objectName) {
    const nomValide = validerObjectName(objectName);

    try {
      const [contenu] = await bucket.file(nomValide).download();
      const buffer = Buffer.isBuffer(contenu)
        ? contenu
        : Buffer.from(contenu || []);

      return Readable.from([buffer]);
    } catch (error) {
      throw classerErreurLectureGcs(error);
    }
  }

  async function remove(objectName) {
    const nomValide = validerObjectName(objectName);

    await bucket.file(nomValide).delete({
      ignoreNotFound: true,
    });
  }

  return {
    create,
    download,
    delete: remove,
  };
}

module.exports = {
  creerStorageAdapterGCS,
  classerErreurLectureGcs,
};
