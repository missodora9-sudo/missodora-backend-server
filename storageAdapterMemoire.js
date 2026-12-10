const { Readable } = require('stream');

function creerStorageAdapterMemoire() {
  const objetsStockes = new Map();
  let panneStockage = false;

  const adapter = {
    async create({ fileName, contentType, data, year, metadata = {} }) {
      if (panneStockage) {
        throw new Error('STOCKAGE_MEMOIRE_INDISPONIBLE');
      }

      if (
        typeof fileName !== 'string' ||
        !fileName ||
        fileName !== fileName.split(/[\\/]/).pop() ||
        contentType !== 'application/pdf' ||
        !Buffer.isBuffer(data) ||
        !Number.isInteger(Number(year)) ||
        Number(year) < 2000 ||
        Number(year) > 9999
      ) {
        throw new Error('STOCKAGE_MEMOIRE_DONNEES_INVALIDES');
      }

      const objectName = 'factures/' + Number(year) + '/' + fileName;

      if (objetsStockes.has(objectName)) {
        throw new Error('STOCKAGE_MEMOIRE_OBJET_DEJA_PRESENT');
      }

      const metadataNettoyee = {};

      for (const [cle, valeur] of Object.entries(metadata)) {
        if (valeur !== undefined && valeur !== null && typeof valeur !== 'object') {
          metadataNettoyee[cle] = String(valeur);
        }
      }

      objetsStockes.set(objectName, {
        data: Buffer.from(data),
        name: fileName,
        contentType,
        metadata: metadataNettoyee,
      });

      return {
        id: objectName,
        name: fileName,
      };
    },

    async download(objectName) {
      if (panneStockage) {
        throw new Error('STOCKAGE_MEMOIRE_INDISPONIBLE');
      }

      const objet = objetsStockes.get(objectName);

      if (!objet) {
        throw new Error('STOCKAGE_MEMOIRE_OBJET_INTROUVABLE');
      }

      return Readable.from([Buffer.from(objet.data)]);
    },

    async delete(objectName) {
      objetsStockes.delete(objectName);
    },
  };

  return {
    adapter,
    objetsStockes,
    definirPanne(active) {
      panneStockage = active === true;
    },
  };
}

module.exports = {
  creerStorageAdapterMemoire,
};
