const express = require("express");

function creerRouteurAdminInvoiceDownload({
  db,
  serviceFactures,
  requireAdmin,
  logAdminActionStrict,
}) {
  const router = express.Router();

  router.get(
    "/admin/factures/:commandeId/telecharger",
    requireAdmin,
    async (req, res) => {
      try {
        if (!db || !serviceFactures) {
          return res
            .status(503)
            .json({ error: "Service de facturation indisponible" });
        }

        const commandeId = String(req.params.commandeId || "").trim();
        if (!commandeId) {
          return res
            .status(400)
            .json({ error: "Identifiant de commande manquant" });
        }

        const commandeRef = db.collection("commandes").doc(commandeId);
        const commandeSnap = await commandeRef.get();
        if (!commandeSnap.exists) {
          return res.status(404).json({ error: "Commande introuvable" });
        }

        const commande = commandeSnap.data();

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

        try {
          await logAdminActionStrict(db, {
            actorUid: req.adminUid,
            action: "admin_download_invoice",
            targetId: commandeId,
            meta: { userId: commande.userId || null },
          });
        } catch (auditError) {
          console.error(
            "[ADMIN INVOICE] Audit strict échoué, téléchargement refusé:",
            auditError.message,
          );
          return res.status(503).json({
            error: "Audit indisponible, action refusée",
          });
        }

        // NOTE SÉCURITÉ : assurerFacture et telechargerFacture sont strictement
        // propriétaires (elles vérifient commande.userId === uid). On leur passe
        // l'uid du propriétaire pour satisfaire ce contrôle. L'accès admin est
        // garanti en amont par requireAdmin (custom claim Firebase vérifié).
        // Si ces fonctions ajoutent un jour une journalisation basée sur uid,
        // il faudra créer des variantes admin pour éviter une trace trompeuse.
        const uidProprietaire = commande.userId;
        if (!uidProprietaire) {
          return res
            .status(409)
            .json({ error: "Propriétaire de la commande introuvable" });
        }

        await serviceFactures.assurerFacture({
          commandeId,
          uid: uidProprietaire,
          commande,
          detail,
          reduction: Number(commande.reductionAppliquee || 0),
          montantCents,
        });

        const envoyee = await serviceFactures.telechargerFacture(
          commandeId,
          uidProprietaire,
          res,
        );
        if (!envoyee && !res.headersSent) {
          return res.status(404).json({ error: "Facture introuvable" });
        }
      } catch (error) {
        console.error("[ADMIN INVOICE] Erreur:", error.message);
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

module.exports = { creerRouteurAdminInvoiceDownload };
