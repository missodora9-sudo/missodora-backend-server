const express = require("express");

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
        if (!res.headersSent) {
          if (String(error.message || "").includes("FACTURE_EN_COURS")) {
            return res.status(409).json({ error: "FACTURE_EN_COURS" });
          }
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
