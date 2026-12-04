
const PDFDocument = require('pdfkit');
const { google } = require('googleapis');
const { Readable } = require('stream');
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

function genererPDF({
  numeroFacture,
  commandeId,
  commande,
  detail,
  reduction,
  montantCents,
}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 42 });
    const morceaux = [];

    doc.on('data', morceau => morceaux.push(morceau));
    doc.on('end', () => resolve(Buffer.concat(morceaux)));
    doc.on('error', reject);

    const bleu = '#0c2461';
    const or = '#c9a227';
    const client = commande.clientSnapshot || {};
    const adresse = commande.adresseLivraison || {};
    const date = new Date().toLocaleDateString('fr-FR');

    // En-tête vendeur
    doc.fillColor(bleu).font('Helvetica-Bold').fontSize(25)
      .text('MissOdora', 42, 42);

    doc.fillColor(or).font('Helvetica').fontSize(9)
      .text('PARFUMERIE & ART DE VIVRE', 44, 71);

    doc.fillColor('#333333').font('Helvetica').fontSize(8)
      .text(SELLER.name, 330, 42, { width: 220, align: 'right' })
      .text(SELLER.address, 330, 55, { width: 220, align: 'right' })
      .text(`SIREN : ${SELLER.siren}`, 330, 68, { width: 220, align: 'right' })
      .text(SELLER.phone, 330, 81, { width: 220, align: 'right' })
      .text(SELLER.email, 330, 94, { width: 220, align: 'right' });

    doc.moveTo(42, 122).lineTo(553, 122)
      .lineWidth(1.5).strokeColor(or).stroke();

    // Numéro et date de facture
    doc.fillColor(bleu).font('Helvetica-Bold').fontSize(23)
      .text('FACTURE', 42, 140);

    doc.fillColor('#333333').font('Helvetica-Bold').fontSize(10)
      .text(`N° ${numeroFacture}`, 42, 174);

    doc.font('Helvetica').fontSize(9)
      .text(`Date : ${date}`, 42, 190)
      .text(`Commande : ${commandeId}`, 42, 204);

    // Coordonnées du client
    doc.roundedRect(320, 140, 233, 92, 6)
      .fillAndStroke('#f3f5f9', '#dce1ea');

    doc.fillColor(bleu).font('Helvetica-Bold').fontSize(10)
      .text('FACTURÉ À', 334, 153);

    const nomClient =
      `${texte(client.prenom, '')} ${texte(client.nom, '')}`.trim() || 'Client';

    doc.fillColor('#333333').font('Helvetica').fontSize(9)
      .text(nomClient, 334, 171, { width: 205 })
      .text(texte(adresse.adresse || adresse.address || adresse.rue), 334, 185, {
        width: 205,
      });

    const ville = [
      adresse.codePostal || adresse.postalCode,
      adresse.ville || adresse.city,
    ].filter(Boolean).join(' ');

    if (ville) {
      doc.text(ville, 334, 198, { width: 205 });
    }

    doc.text(texte(client.email), 334, 212, { width: 205 });

    // Tableau des articles
    let y = 260;

    doc.rect(42, y, 511, 25).fill(bleu);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8)
      .text('DÉSIGNATION', 50, y + 8, { width: 220 })
      .text('QTÉ', 330, y + 8, { width: 35, align: 'right' })
      .text('PRIX UNIT.', 375, y + 8, { width: 75, align: 'right' })
      .text('TOTAL', 460, y + 8, { width: 83, align: 'right' });

    y += 25;

    for (const article of detail) {
      const designation =
        `${texte(article.nom)}${article.contenance ? ` - ${article.contenance}` : ''}` +
        `${article.source === 'flash' ? ' (vente flash)' : ''}`;

      const hauteur = Math.max(
        25,
        doc.heightOfString(designation, { width: 260 }) + 12
      );

      if (y + hauteur > 700) {
        doc.addPage();
        y = 50;
      }

      doc.moveTo(42, y + hauteur).lineTo(553, y + hauteur)
        .lineWidth(0.5).strokeColor('#e3e6ec').stroke();

      doc.fillColor('#333333').font('Helvetica').fontSize(8)
        .text(designation, 50, y + 8, { width: 260 })
        .text(String(article.quantite || 1), 330, y + 8, {
          width: 35,
          align: 'right',
        })
        .text(euros(Math.round(Number(article.prixUnitaire || 0) * 100)), 375, y + 8, {
          width: 75,
          align: 'right',
        })
        .text(euros(article.sousTotalCents), 460, y + 8, {
          width: 83,
          align: 'right',
        });

      y += hauteur;
    }

    // Totaux
    y += 18;

    const totalArticles = detail.reduce(
      (somme, article) => somme + Number(article.sousTotalCents || 0),
      0
    );

    const montantReduction = Math.max(
      0,
      totalArticles - Number(montantCents || 0)
    );

    function ligneTotal(libelle, montant, gras = false, couleur = '#333333') {
      doc.fillColor(couleur)
        .font(gras ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(gras ? 12 : 9);

      doc.text(libelle, 330, y, { width: 125 });
      doc.text(euros(montant), 455, y, {
        width: 98,
        align: 'right',
      });

      y += gras ? 22 : 17;
    }

    ligneTotal('Total articles', totalArticles);

    if (Number(reduction) > 0 && montantReduction > 0) {
      ligneTotal(
        `Réduction (${Number(reduction)} %)`,
        -montantReduction
      );
    }

    doc.moveTo(320, y - 5).lineTo(553, y - 5)
      .lineWidth(1).strokeColor(or).stroke();

    ligneTotal('TOTAL À PAYER', montantCents, true, bleu);

    y += 22;

    doc.fillColor('#555555').font('Helvetica').fontSize(8)
      .text(SELLER.vat, 42, y, {
        width: 511,
        align: 'center',
      });

    y += 28;

    doc.fillColor(or).font('Helvetica-Bold').fontSize(11)
      .text('Merci pour votre confiance !', 42, y, {
        width: 511,
        align: 'center',
      });

    doc.fillColor('#777777').font('Helvetica').fontSize(7)
      .text('Facture générée électroniquement par MissOdora.', 42, y + 18, {
        width: 511,
        align: 'center',
      });

    doc.end();
  });
}

function creerServiceFactures({
  db,
  FieldValue,
  firebaseKeyPath,
  isIsolatedTest = false,
}) {
  let drivePromise = null;

  async function obtenirDrive() {
    if (isIsolatedTest) {
      throw new Error('Google Drive désactivé dans les tests.');
    }

    // Authentification OAuth utilisateur (missodora9@gmail.com) : un compte de
    // service ne peut pas posséder de fichiers Drive (pas de quota de stockage).
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const refreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN;

    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error(
        'Identifiants OAuth Google Drive manquants (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET / GOOGLE_OAUTH_REFRESH_TOKEN).'
      );
    }

    const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
    oauth2.setCredentials({ refresh_token: refreshToken });

    return google.drive({ version: 'v3', auth: oauth2 });
  }

  async function obtenirDriveMemoise() {
    if (!drivePromise) {
      drivePromise = obtenirDrive().catch(erreur => {
        // Ne pas mémoriser un échec : autoriser une nouvelle tentative ultérieure.
        drivePromise = null;
        throw erreur;
      });
    }
    return drivePromise;
  }

  async function chercherFichier(drive, dossierId, commandeId) {
    const resultat = await drive.files.list({
      q: `'${dossierId}' in parents and trashed = false and appProperties has { key='missodoraOrderId' and value='${commandeId}' }`,
      fields: 'files(id,name)',
      pageSize: 10,
    });

    return resultat.data.files?.[0] || null;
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

    if (commande.statut !== 'payée') {
      throw new Error('La commande doit être payée.');
    }

    const annee = new Date().getFullYear();
    const dossierId = process.env[`DRIVE_FOLDER_${annee}_ID`];

    if (!dossierId) {
      throw new Error(`Dossier Google Drive ${annee} non configuré.`);
    }

    const factureRef = db.collection('factures').doc(String(commandeId));
    const verrou = crypto.randomUUID();

    await db.runTransaction(async transaction => {
      const factureSnap = await transaction.get(factureRef);

      if (factureSnap.exists) {
        const facture = factureSnap.data();

        if (facture.status === 'ready' && facture.driveFileId) {
          return;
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

      const numero = Number(
        compteurSnap.exists ? compteurSnap.data().dernierNumero || 0 : 0
      ) + 1;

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

    if (facture.status === 'ready' && facture.driveFileId) {
      return facture;
    }

    if (facture.lockToken !== verrou) {
      throw new Error('FACTURE_EN_COURS');
    }

    try {
      const drive = await obtenirDriveMemoise();

      let fichier = await chercherFichier(
        drive,
        dossierId,
        String(commandeId)
      );

      if (!fichier) {
        const pdf = await genererPDF({
          numeroFacture: facture.invoiceNumber,
          commandeId: String(commandeId),
          commande,
          detail,
          reduction,
          montantCents,
        });

        const resultat = await drive.files.create({
          requestBody: {
            name: `${facture.invoiceNumber}_${commandeId}.pdf`,
            mimeType: 'application/pdf',
            parents: [dossierId],
            appProperties: {
              missodoraOrderId: String(commandeId),
            },
          },
          media: {
            mimeType: 'application/pdf',
            body: Readable.from(pdf),
          },
          fields: 'id,name',
        });

        fichier = resultat.data;
      }

      await factureRef.update({
        status: 'ready',
        driveFileId: fichier.id,
        driveFileName: fichier.name,
        amountCents: Number(montantCents),
        reduction: Number(reduction || 0),
        completedAt: new Date(),
        updatedAt: new Date(),
        leaseUntil: FieldValue.delete(),
        lockToken: FieldValue.delete(),
        lastError: FieldValue.delete(),
      });

      return (await factureRef.get()).data();

    } catch (error) {
      await factureRef.update({
        status: 'error',
        lastError: String(error.message || error).slice(0, 500),
        updatedAt: new Date(),
        leaseUntil: FieldValue.delete(),
        lockToken: FieldValue.delete(),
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
      !facture.driveFileId
    ) {
      return false;
    }

    const drive = await obtenirDriveMemoise();

    const resultat = await drive.files.get(
      {
        fileId: facture.driveFileId,
        alt: 'media',
      },
      {
        responseType: 'stream',
      }
    );

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${facture.invoiceNumber}.pdf"`
    );

    resultat.data.on('error', erreur => res.destroy(erreur));
    resultat.data.pipe(res);

    return true;
  }

  return {
    assurerFacture,
    telechargerFacture,
  };
}

module.exports = {
  creerServiceFactures,
};
