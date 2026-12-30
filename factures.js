
const PDFDocument = require('pdfkit');
const crypto = require('crypto');

const SELLER = {
  name: 'MissOdora - Entreprise individuelle',
  address: '56 chemin de Revaison, 69800 Saint-Priest, France',
  siren: '132 509 266',
  phone: '+33 7 88 51 62 74',
  email: 'contact@missodora.com',
  vat: 'TVA non applicable, art. 293 B du CGI',
};

function euros(cents) {
  return (Number(cents || 0) / 100).toLocaleString('fr-FR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }) + ' €';
}

function texte(value, fallback = '-') {
  const result = String(value ?? '').trim();
  return result || fallback;
}

const STATUTS_FACTURE_TELECHARGEABLE = Object.freeze([
  'payée',
  'expédiée',
  'livrée',
]);

function statutFactureTelechargeable(statut) {
  return STATUTS_FACTURE_TELECHARGEABLE.includes(String(statut || ''));
}


function genererPDF({
  numeroFacture,
  commandeId,
  commande,
  detail,
  reduction,
  montantCents,
  dateEmission,
}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 42,
      bufferPages: true,
    });

    const morceaux = [];

    doc.on('data', morceau => morceaux.push(morceau));
    doc.on('end', () => resolve(Buffer.concat(morceaux)));
    doc.on('error', reject);

    const bleu = '#0c2461';
    const or = '#c9a227';
    const fond = '#f7f8fb';
    const textePrincipal = '#303746';
    const gris = '#697386';
    const largeur = 511;

    const client = commande.clientSnapshot || {};
    const adresse = commande.adresseLivraison || {};
    const dateValide =
  dateEmission instanceof Date &&
  !Number.isNaN(dateEmission.getTime())
    ? dateEmission
    : new Date();

const date = dateValide.toLocaleDateString('fr-FR', {
  timeZone: 'Europe/Paris',
});

    const logoPath = require('path').join(__dirname, 'MissOdoraLogo.png');

    // --------------------------------------------------
    // EN-TÊTE
    // --------------------------------------------------

    try {
      doc.image(logoPath, 42, 32, {
        fit: [115, 75],
        align: 'left',
        valign: 'center',
      });
    } catch (error) {
      doc.fillColor(bleu)
        .font('Helvetica-Bold')
        .fontSize(25)
        .text('MissOdora', 42, 48);
    }

    doc.fillColor(textePrincipal)
      .font('Helvetica-Bold')
      .fontSize(8)
      .text(SELLER.name, 285, 39, {
        width: 268,
        align: 'right',
      });

    doc.font('Helvetica')
      .fontSize(8)
      .fillColor(gris)
      .text(SELLER.address, 285, 54, {
        width: 268,
        align: 'right',
      })
      .text(`SIREN : ${SELLER.siren}`, 285, 67, {
        width: 268,
        align: 'right',
      })
      .text(SELLER.phone, 285, 80, {
        width: 268,
        align: 'right',
      })
      .text(SELLER.email, 285, 93, {
        width: 268,
        align: 'right',
      });

    doc.moveTo(42, 122)
      .lineTo(553, 122)
      .lineWidth(2)
      .strokeColor(or)
      .stroke();

    // --------------------------------------------------
    // TITRE ET INFORMATIONS FACTURE
    // --------------------------------------------------

    doc.fillColor(bleu)
      .font('Helvetica-Bold')
      .fontSize(27)
      .text('FACTURE', 42, 145);

    doc.fillColor(or)
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(`N° ${numeroFacture}`, 44, 184);

    doc.fillColor(gris)
      .font('Helvetica')
      .fontSize(9)
      .text(`Date d'émission : ${date}`, 44, 203)
      .text(`Référence commande : ${commandeId}`, 44, 219);

    // --------------------------------------------------
    // ENCADRÉ CLIENT
    // --------------------------------------------------

    doc.roundedRect(310, 145, 243, 112, 8)
      .fillAndStroke(fond, '#e1e5ed');

    doc.fillColor(or)
      .font('Helvetica-Bold')
      .fontSize(9)
      .text('FACTURÉ À', 326, 160);

    const nomClient =
      `${texte(client.prenom, '')} ${texte(client.nom, '')}`.trim() || 'Client';

    doc.fillColor(textePrincipal)
      .font('Helvetica-Bold')
      .fontSize(10)
      .text(nomClient, 326, 180, { width: 211 });

    doc.font('Helvetica')
      .fontSize(8.5)
      .fillColor(gris);

    let adresseY = 198;

    const adresseClient = texte(
      adresse.adresse || adresse.address || adresse.rue,
      ''
    );

    if (adresseClient) {
      doc.text(adresseClient, 326, adresseY, { width: 211 });
      adresseY += 15;
    }

    const ville = [
      adresse.codePostal || adresse.postalCode,
      adresse.ville || adresse.city,
    ].filter(Boolean).join(' ');

    if (ville) {
      doc.text(ville, 326, adresseY, { width: 211 });
      adresseY += 15;
    }

    doc.text(texte(client.email), 326, adresseY, {
      width: 211,
    });

    // --------------------------------------------------
    // TABLEAU DES ARTICLES
    // --------------------------------------------------

    let y = 292;

    function dessinerEnteteTableau() {
      doc.roundedRect(42, y, largeur, 31, 5)
        .fill(bleu);

      doc.fillColor('#ffffff')
        .font('Helvetica-Bold')
        .fontSize(8)
        .text('DÉSIGNATION', 53, y + 11, { width: 235 })
        .text('QTÉ', 300, y + 11, {
          width: 35,
          align: 'right',
        })
        .text('PRIX UNIT.', 350, y + 11, {
          width: 85,
          align: 'right',
        })
        .text('TOTAL', 450, y + 11, {
          width: 93,
          align: 'right',
        });

      y += 31;
    }

    function nouvellePageArticles() {
      doc.addPage();
      y = 55;
      dessinerEnteteTableau();
    }

    dessinerEnteteTableau();

    for (const article of detail) {
      const designation =
        `${texte(article.nom)}` +
        `${article.contenance ? ` - ${article.contenance}` : ''}` +
        `${article.source === 'flash' ? ' (vente flash)' : ''}`;

      doc.font('Helvetica').fontSize(8.5);

      const hauteurTexte = doc.heightOfString(designation, {
        width: 235,
        lineGap: 3,
      });

      const hauteur = Math.max(39, hauteurTexte + 18);

      if (y + hauteur > 710) {
        nouvellePageArticles();
      }

      if (Math.floor(y / hauteur) % 2 === 0) {
        doc.rect(42, y, largeur, hauteur)
          .fill('#fafbfc');
      }

      doc.moveTo(42, y + hauteur)
        .lineTo(553, y + hauteur)
        .lineWidth(0.5)
        .strokeColor('#e5e8ef')
        .stroke();

      const texteY = y + Math.max(9, (hauteur - hauteurTexte) / 2);

      doc.fillColor(textePrincipal)
        .font('Helvetica')
        .fontSize(8.5)
        .text(designation, 53, texteY, {
          width: 235,
          lineGap: 3,
        });

      doc.font('Helvetica')
        .fontSize(8.5)
        .text(String(article.quantite || 1), 300, y + 13, {
          width: 35,
          align: 'right',
        })
        .text(
          euros(Math.round(Number(article.prixUnitaire || 0) * 100)),
          350,
          y + 13,
          { width: 85, align: 'right' }
        )
        .text(euros(article.sousTotalCents), 450, y + 13, {
          width: 93,
          align: 'right',
        });

      y += hauteur;
    }

    // --------------------------------------------------
    // TOTAUX
    // --------------------------------------------------

    y += 25;

    if (y + 145 > 720) {
      doc.addPage();
      y = 65;
    }

    const totalArticles = detail.reduce(
      (somme, article) =>
        somme + Number(article.sousTotalCents || 0),
      0
    );

    const montantReduction = Math.max(
      0,
      totalArticles - Number(montantCents || 0)
    );

    function ligneTotal(libelle, montant, gras = false, couleur = textePrincipal) {
      doc.fillColor(couleur)
        .font(gras ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(gras ? 13 : 9.5);

      doc.text(libelle, 315, y, { width: 130 });

      doc.text(euros(montant), 445, y, {
        width: 108,
        align: 'right',
      });

      y += gras ? 28 : 22;
    }

    ligneTotal('Total des articles', totalArticles);

    if (Number(reduction) > 0 && montantReduction > 0) {
      ligneTotal(
        `Réduction (${Number(reduction)} %)`,
        -montantReduction,
        false,
        '#218653'
      );
    }

    doc.moveTo(315, y - 7)
      .lineTo(553, y - 7)
      .lineWidth(1.5)
      .strokeColor(or)
      .stroke();

    ligneTotal('TOTAL À PAYER', montantCents, true, bleu);

    // --------------------------------------------------
    // MENTIONS LÉGALES ET REMERCIEMENTS
    // --------------------------------------------------

    y += 18;

    if (y + 75 > 770) {
      doc.addPage();
      y = 100;
    }

    doc.roundedRect(42, y, largeur, 35, 5)
      .fill(fond);

    doc.fillColor(gris)
      .font('Helvetica')
      .fontSize(8)
      .text(SELLER.vat, 52, y + 13, {
        width: 491,
        align: 'center',
      });

    y += 58;

    doc.fillColor(bleu)
      .font('Helvetica-Bold')
      .fontSize(12)
      .text('Merci pour votre confiance !', 42, y, {
        width: largeur,
        align: 'center',
      });

    doc.fillColor(gris)
      .font('Helvetica')
      .fontSize(8)
      .text('MissOdora vous remercie pour votre commande.', 42, y + 20, {
        width: largeur,
        align: 'center',
      });

    
    // --------------------------------------------------
    // PIED DE PAGE ET NUMÉROTATION
    // --------------------------------------------------

    const pages = doc.bufferedPageRange();

    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(pages.start + i);

      doc.moveTo(42, 765)
        .lineTo(553, 765)
        .lineWidth(0.7)
        .strokeColor('#e0e4eb')
        .stroke();

      doc.fillColor(gris)
        .font('Helvetica')
        .fontSize(7)
        .text('MissOdora - Facture générée électroniquement', 42, 778, {
          width: 350,
          lineBreak: false,
        });

      doc.text(`Page ${i + 1} / ${pages.count}`, 430, 778, {
        width: 123,
        align: 'right',
        lineBreak: false,
      });
    }

        doc.end();
  });
}


function creerServiceFactures({
  db,
  FieldValue,
  storageAdapter,
}) {
  // GCS est désormais le seul fournisseur de stockage autorisé.
  if (
    !storageAdapter ||
    typeof storageAdapter.create !== 'function' ||
    typeof storageAdapter.download !== 'function' ||
    typeof storageAdapter.delete !== 'function'
  ) {
    throw new Error('STORAGE_GCS_NON_CONFIGURE');
  }



  async function assurerFacture({
    commandeId,
    uid,
    commande,
    detail,
    reduction,
    montantCents,
  }) {
    if (
      !commandeId ||
      !uid ||
      !commande ||
      !Array.isArray(detail) ||
      detail.length === 0
    ) {
      throw new Error('Données insuffisantes pour créer la facture.');
    }

    if (commande.userId !== uid) {
      throw new Error('Commande non autorisée pour cet utilisateur.');
    }

    if (!statutFactureTelechargeable(commande.statut)) {
      throw new Error('La commande doit être payée.');
    }
	
	if (
  !Number.isSafeInteger(Number(montantCents)) ||
  Number(montantCents) <= 0
) {
  throw new Error('MONTANT_FACTURE_INVALIDE');
}

        const datePaiement = commande.datePaiement?.toDate
      ? commande.datePaiement.toDate()
      : new Date(commande.datePaiement || Date.now());

    const annee = Number(
  new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
  }).format(
    Number.isNaN(datePaiement.getTime())
      ? new Date()
      : datePaiement
  )
);

    const factureRef = db.collection('factures').doc(String(commandeId));
    const verrou = crypto.randomUUID();

    await db.runTransaction(async transaction => {
      const factureSnap = await transaction.get(factureRef);

      if (factureSnap.exists) {
        const facture = factureSnap.data();

        if (
  facture.status === 'ready' &&
  facture.storageProvider === 'gcs' &&
  facture.storageObjectName
) {
  const montantEnregistre = Number(facture.amountCents);

  if (
    !Number.isSafeInteger(montantEnregistre) ||
    montantEnregistre !== Number(montantCents)
  ) {
    throw new Error('FACTURE_MONTANT_INCOHERENT');
  }

  return facture;
}

        const finVerrou = facture.leaseUntil?.toDate
          ? facture.leaseUntil.toDate().getTime()
          : 0;

        if (facture.status === 'generating' && finVerrou > Date.now()) {
          throw new Error('FACTURE_EN_COURS');
        }

        transaction.update(factureRef, {
          status: 'generating',
          lockToken: verrou,
          leaseUntil: new Date(Date.now() + 5 * 60 * 1000),
          updatedAt: new Date(),
          lastError: FieldValue.delete(),
        });

        return;
      }

      const compteurRef = db.collection('facturation').doc(`compteur_${annee}`);
      const compteurSnap = await transaction.get(compteurRef);

      const dernierNumero = compteurSnap.exists
  ? Number(compteurSnap.data().dernierNumero ?? 0)
  : 0;

if (
  !Number.isSafeInteger(dernierNumero) ||
  dernierNumero < 0 ||
  dernierNumero >= 999999
) {
  throw new Error('COMPTEUR_FACTURE_INVALIDE');
}

const numero = dernierNumero + 1;

      const numeroFacture =
        `FAC-${annee}-${String(numero).padStart(6, '0')}`;

      transaction.set(compteurRef, {
        dernierNumero: numero,
        updatedAt: new Date(),
      }, { merge: true });

      transaction.create(factureRef, {
        orderId: String(commandeId),
        uid,
        invoiceNumber: numeroFacture,
        year: annee,
        status: 'generating',
        lockToken: verrou,
        leaseUntil: new Date(Date.now() + 5 * 60 * 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    });

    const factureSnap = await factureRef.get();
    const facture = factureSnap.data();

    if (
  facture.status === 'ready' &&
  facture.storageProvider === 'gcs' &&
  facture.storageObjectName
) {
  const montantEnregistre = Number(facture.amountCents);

  if (
    !Number.isSafeInteger(montantEnregistre) ||
    montantEnregistre !== Number(montantCents)
  ) {
    throw new Error('FACTURE_MONTANT_INCOHERENT');
  }

  return facture;
}

if (facture.lockToken !== verrou) {
  throw new Error('FACTURE_EN_COURS');
}
const numeroFactureValide = /^FAC-\d{4}-\d{6}$/.test(
  String(facture.invoiceNumber || '')
);

if (!numeroFactureValide) {
  throw new Error('NUMERO_FACTURE_INVALIDE');
}

let fichier = null;
let fichierCreeParCetteTentative = null;

try {
		
		const anneeEnregistree = Number(facture.year);

    const correspondanceNumero = String(
      facture.invoiceNumber || ''
    ).match(/^FAC-(\d{4})-/);
		
		const anneeNumero = correspondanceNumero
      ? Number(correspondanceNumero[1])
      : null;

    if (
      Number.isInteger(anneeEnregistree) &&
      anneeNumero !== null &&
      anneeEnregistree !== anneeNumero
    ) {
      throw new Error('FACTURE_ANNEE_INCOHERENTE');
    }

    const anneeFacture =
      Number.isInteger(anneeEnregistree) &&
      anneeEnregistree >= 2000 &&
      anneeEnregistree <= 9999
        ? anneeEnregistree
        : anneeNumero || annee;


 const dateEmission = new Date();     
const pdf = await genererPDF({
  numeroFacture: facture.invoiceNumber,
  commandeId: String(commandeId),
  commande,
  detail,
  reduction,
  montantCents,
  dateEmission,
});

// Chaque tentative possède son propre fichier.
// Une ancienne génération ne peut donc pas écraser un PDF récent.
const nomFichier =
  `${facture.invoiceNumber}_${commandeId}_${verrou}.pdf`;


  
const resultat = await storageAdapter.create({
  fileName: nomFichier,
  contentType: 'application/pdf',
  data: pdf,
  year: anneeFacture,
  metadata: {
    orderId: String(commandeId),
    lockToken: verrou,
  },
});

if (!resultat || !resultat.id) {
  throw new Error('STORAGE_FICHIER_ID_MANQUANT');
}

fichier = {
  id: resultat.id,
  name: resultat.name || nomFichier,
};

fichierCreeParCetteTentative = fichier.id;



            await db.runTransaction(async (transaction) => {
        const factureActuelleSnap = await transaction.get(factureRef);

        if (!factureActuelleSnap.exists) {
          throw new Error('FACTURE_INTROUVABLE');
        }

        const factureActuelle = factureActuelleSnap.data();

        if (
          factureActuelle.lockToken !== verrou ||
          factureActuelle.status !== 'generating'
        ) {
          throw new Error('VERROU_FACTURE_PERDU');
        }

        transaction.update(factureRef, {
  status: 'ready',
  storageProvider: 'gcs',
  storageObjectName: fichier.id,
  storageFileName: fichier.name,
  amountCents: Number(montantCents),
  reduction: Number(reduction || 0),
  issuedAt: dateEmission,
  completedAt: new Date(),
  updatedAt: new Date(),
  leaseUntil: FieldValue.delete(),
  lockToken: FieldValue.delete(),
  lastError: FieldValue.delete(),
});
      });

      return (await factureRef.get()).data();


        } catch (error) {
            // Nettoyer uniquement le fichier créé par cette tentative,
      // et seulement s'il n'est pas déjà référencé par une facture.
      if (fichierCreeParCetteTentative) {
  try {
    const factureVerifSnap = await factureRef.get();

    const factureVerifiee = factureVerifSnap.exists
      ? factureVerifSnap.data()
      : null;

    const fichierDejaReference =
      factureVerifiee &&
      factureVerifiee.storageProvider === 'gcs' &&
      factureVerifiee.storageObjectName ===
        fichierCreeParCetteTentative;

    if (!fichierDejaReference) {
      await storageAdapter.delete(
        fichierCreeParCetteTentative
      );
    }
  } catch (erreurNettoyage) {
    // En cas de doute, conserver le fichier.
  }
}

      await db.runTransaction(async (transaction) => {
        const factureActuelleSnap = await transaction.get(factureRef);

        if (!factureActuelleSnap.exists) return;

        const factureActuelle = factureActuelleSnap.data();

        if (
          factureActuelle.lockToken !== verrou ||
          factureActuelle.status !== 'generating'
        ) {
          return;
        }

        transaction.update(factureRef, {
          status: 'error',
          lastError: String(error.message || error).slice(0, 500),
          updatedAt: new Date(),
          leaseUntil: FieldValue.delete(),
          lockToken: FieldValue.delete(),
        });
      }).catch(() => {});

      throw error;
    }

  }

    async function telechargerFacture(commandeId, uid, res) {
  const factureSnap = await db.collection('factures')
    .doc(String(commandeId))
    .get();

  if (!factureSnap.exists) return false;

  const facture = factureSnap.data();

  if (
    facture.uid !== uid ||
    facture.status !== 'ready' ||
    facture.storageProvider !== 'gcs' ||
    !facture.storageObjectName
  ) {
    return false;
  }

  function classerErreurLecture(erreur) {
    const message = String((erreur && erreur.message) || erreur || '');
    if (
      message === 'STORAGE_OBJET_INTROUVABLE' ||
      message === 'STOCKAGE_MEMOIRE_OBJET_INTROUVABLE'
    ) {
      const err = new Error('STORAGE_OBJET_INTROUVABLE');
      err.code = 'STORAGE_OBJET_INTROUVABLE';
      return err;
    }
    if (message === 'STORAGE_ACCES_REFUSE') {
      const err = new Error('STORAGE_ACCES_REFUSE');
      err.code = 'STORAGE_ACCES_REFUSE';
      return err;
    }
    if (
      message === 'STORAGE_INDISPONIBLE' ||
      message === 'STOCKAGE_MEMOIRE_INDISPONIBLE'
    ) {
      const err = new Error('STORAGE_INDISPONIBLE');
      err.code = 'STORAGE_INDISPONIBLE';
      return err;
    }

    const codeHttp = Number(erreur && erreur.code);
    if (codeHttp === 404) {
      const err = new Error('STORAGE_OBJET_INTROUVABLE');
      err.code = 'STORAGE_OBJET_INTROUVABLE';
      return err;
    }
    if (codeHttp === 403) {
      const err = new Error('STORAGE_ACCES_REFUSE');
      err.code = 'STORAGE_ACCES_REFUSE';
      return err;
    }
    if (codeHttp === 429 || (codeHttp >= 500 && codeHttp <= 599)) {
      const err = new Error('STORAGE_INDISPONIBLE');
      err.code = 'STORAGE_INDISPONIBLE';
      return err;
    }

    if (!Number.isInteger(codeHttp) && /No such object/i.test(message)) {
      const err = new Error('STORAGE_OBJET_INTROUVABLE');
      err.code = 'STORAGE_OBJET_INTROUVABLE';
      return err;
    }

    return erreur instanceof Error ? erreur : new Error(message);
  }

  function lireFluxComplet(flux) {
    return new Promise((resolve, reject) => {
      const morceaux = [];
      let termine = false;

      const retirer = () => {
        flux.removeListener('error', echouer);
        flux.removeListener('data', surDonnees);
        flux.removeListener('end', reussir);
        flux.removeListener('close', surFermeture);
      };

      const echouer = (erreur) => {
        if (termine) return;
        termine = true;
        retirer();
        reject(classerErreurLecture(erreur));
      };

      const reussir = () => {
        if (termine) return;
        termine = true;
        retirer();
        resolve(Buffer.concat(morceaux));
      };

      const surFermeture = () => {
        if (termine) return;
        const erreur = new Error('STORAGE_FLUX_INTERROMPU');
        erreur.code = 'STORAGE_FLUX_INTERROMPU';
        echouer(erreur);
      };

      const surDonnees = (morceau) => {
        if (termine) return;
        morceaux.push(Buffer.isBuffer(morceau) ? morceau : Buffer.from(morceau));
      };

      flux.once('error', echouer);
      flux.on('data', surDonnees);
      flux.once('end', reussir);
      flux.once('close', surFermeture);
    });
  }

  let flux;
  try {
    flux = await storageAdapter.download(
      facture.storageObjectName
    );
  } catch (erreur) {
    throw classerErreurLecture(erreur);
  }

  if (!flux || typeof flux.pipe !== 'function') {
    throw new Error('STORAGE_FLUX_INVALIDE');
  }

  const pdf = await lireFluxComplet(flux);

  if (!Buffer.isBuffer(pdf) || pdf.length === 0) {
    throw new Error('STORAGE_FLUX_INVALIDE');
  }

  if (res.headersSent) {
    throw new Error('STORAGE_EN_TETES_DEJA_ENVOYES');
  }

  return await new Promise((resolve, reject) => {
    let termine = false;

    const retirer = () => {
      res.removeListener('error', surErreur);
      res.removeListener('finish', surFinish);
      res.removeListener('close', surClose);
    };

    const reponseEncoreOuverte = () =>
      res.destroyed !== true
      && res.closed !== true
      && res.writableEnded !== true;

    const detruireSiBesoin = (erreur) => {
      if (
        res.headersSent
        && reponseEncoreOuverte()
        && typeof res.destroy === 'function'
      ) {
        res.destroy(erreur);
      }
    };

    const surFinish = () => {
      if (termine) return;
      termine = true;
      retirer();
      resolve(true);
    };

    const surErreur = (erreur) => {
      if (termine) return;
      termine = true;
      retirer();
      detruireSiBesoin(erreur);
      reject(classerErreurLecture(erreur));
    };

    const surClose = () => {
      if (termine) return;
      termine = true;
      retirer();
      const erreur = new Error('STORAGE_REPONSE_INTERROMPUE');
      erreur.code = 'STORAGE_REPONSE_INTERROMPUE';
      reject(classerErreurLecture(erreur));
    };

    res.once('error', surErreur);
    res.once('finish', surFinish);
    res.once('close', surClose);

    try {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${facture.invoiceNumber}.pdf"`
      );
      res.end(pdf);
    } catch (erreur) {
      surErreur(erreur);
    }
  });
}

  return {
    assurerFacture,
    telechargerFacture,
  };
}

module.exports = {
  creerServiceFactures,
  STATUTS_FACTURE_TELECHARGEABLE,
  statutFactureTelechargeable,
};
