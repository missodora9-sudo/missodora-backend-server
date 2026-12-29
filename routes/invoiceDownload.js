const express = require("express");

function repondreErreurTelechargementFacture(res, error) {
  if (res.headersSent) return true;

  const message = String((error && error.message) || "");
  const code = error && error.code;

  if (
    message === "STORAGE_OBJET_INTROUVABLE" ||
    code === "STORAGE_OBJET_INTROUVABLE"
  ) {
    res.status(409).json({ error: "FACTURE_FICHIER_INTROUVABLE" });
    return true;
  }

  if (
    message === "STORAGE_ACCES_REFUSE" ||
    code === "STORAGE_ACCES_REFUSE"
  ) {
    res.status(503).json({ error: "STOCKAGE_ACCES_REFUSE" });
    return true;
  }

  if (
    message === "STORAGE_INDISPONIBLE" ||
    code === "STORAGE_INDISPONIBLE" ||
    message === "STOCKAGE_MEMOIRE_INDISPONIBLE" ||
    message === "STORAGE_FLUX_INTERROMPU" ||
    code === "STORAGE_FLUX_INTERROMPU"
  ) {
    res.status(503).json({ error: "STOCKAGE_INDISPONIBLE" });
    return true;
  }

  if (message.includes("FACTURE_EN_COURS")) {
    res.status(409).json({ error: "FACTURE_EN_COURS" });
    return true;
  }

  return false;
}

function creerRouteurInvoiceDownload({
  db,
  serviceFactures,
  requireUser,
  requireGenerationActive,
}) {
  const router = express.Router();

  router.get(
    "/factures/:commandeId/telecharger",
    requireUser,
    requireGenerationActive,
    async (req, res) => {
      try {
        if (!db || !serviceFactures) {
          return res
            .status(503)
            .json({ error: "Service de facturation indisponible" });
        }

        const commandeId = String(req.params.commandeId || "").trim();
        if (!commandeId)
          return res
            .status(400)
            .json({ error: "Identifiant de commande manquant" });

        const commandeRef = db.collection("commandes").doc(commandeId);
        const commandeSnap = await commandeRef.get();
        if (!commandeSnap.exists)
          return res.status(404).json({ error: "Commande introuvable" });

        const commande = commandeSnap.data();
        if (String(commande.userId || "") !== req.uid) {
          return res.status(404).json({ error: "Commande introuvable" });
        }
        if (commande.statut !== "payée" || !commande.stripePaymentIntentId) {
          return res.status(409).json({ error: "Commande non payée" });
        }

        const detail = commande.detailFacturation;
        const montantCents = Number(commande.montantRecalcule);
        if (
          !Array.isArray(detail) ||
          detail.length === 0 ||
          !Number.isSafeInteger(montantCents) ||
          montantCents <= 0
        ) {
          return res
            .status(409)
            .json({ error: "Données de facture indisponibles" });
        }

        await serviceFactures.assurerFacture({
          commandeId,
          uid: req.uid,
          commande,
          detail,
          reduction: Number(commande.reductionAppliquee || 0),
          montantCents,
        });

        const envoyee = await serviceFactures.telechargerFacture(
          commandeId,
          req.uid,
          res,
        );
        if (!envoyee && !res.headersSent) {
          return res.status(404).json({ error: "Facture introuvable" });
        }
      } catch (error) {
        console.error("[FACTURE] Erreur téléchargement/régénération:", error);
        if (repondreErreurTelechargementFacture(res, error)) {
          return;
        }
        if (!res.headersSent) {
          return res
            .status(500)
            .json({ error: "Impossible de récupérer la facture" });
        }
      }
    },
  );

  return router;
}

module.exports = { creerRouteurInvoiceDownload };
