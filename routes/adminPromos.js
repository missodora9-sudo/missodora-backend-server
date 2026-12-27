const express = require("express");

function creerRouteurAdminPromos({ db, requireAdmin, logAdminAction }) {
  const router = express.Router();

  // =====================================================
  // 🎁 GESTION DES CODES PROMO (ADMIN)
  // =====================================================

  router.get("/admin/promos", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const snapshot = await db
        .collection("promo_codes")
        .orderBy("code", "asc")
        .get();
      const promos = snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));

      return res.json({ success: true, promos });
    } catch (error) {
      console.error("[ADMIN] Erreur liste promos:", error);
      return res
        .status(500)
        .json({ error: "Impossible de charger les codes promo" });
    }
  });

  router.post("/admin/promos", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const code = String(req.body?.code || "")
        .trim()
        .toUpperCase();
      const reduction = Number(req.body?.reduction);
      const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;

      if (!code || code.length < 3 || code.length > 30) {
        return res.status(400).json({
          error: "Code invalide (3 à 30 caractères)",
        });
      }

      if (!Number.isFinite(reduction) || reduction <= 0 || reduction >= 100) {
        return res.status(400).json({
          error: "Réduction invalide (entre 1 et 99)",
        });
      }

      if (expiresAt && Number.isNaN(expiresAt.getTime())) {
        return res.status(400).json({
          error: "Date d’expiration invalide",
        });
      }

      const docRef = db.collection("promo_codes").doc(code);

      const created = await db.runTransaction(async (transaction) => {
        const existing = await transaction.get(docRef);

        if (existing.exists) {
          return false;
        }

        transaction.create(docRef, {
          code,
          reduction,
          isActive: true,
          status: "active",
          expiresAt,
          reservedByUid: null,
          reservedCommandeId: null,
          reservedAttemptId: null,
          reservedPaymentIntentId: null,
          reservedAt: null,
          usedByUid: null,
          usedCommandeId: null,
          usedPaymentIntentId: null,
          usedAt: null,
          createdAt: new Date(),
          createdBy: req.adminUid,
        });

        return true;
      });

      if (!created) {
        return res.status(409).json({
          error:
            "Ce code existe déjà. Supprimez-le manuellement avant de le recréer.",
        });
      }

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "create_promo",
        targetId: code,
        before: null,
        after: { code, reduction, expiresAt, isActive: true, status: "active" },
      });

      console.log(`[ADMIN] Code promo créé : ${code} (${reduction}%)`);

      return res.status(201).json({
        success: true,
        code,
        reduction,
      });
    } catch (error) {
      console.error("[ADMIN] Erreur création promo:", error);

      return res.status(500).json({
        error: "Impossible de créer le code promo",
      });
    }
  });

  // =====================================================
  // 🔒 DÉSACTIVATION D'UN CODE PROMO (ADMIN)
  // =====================================================

  router.post("/admin/promos/:code/disable", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const code = String(req.params.code || "")
        .trim()
        .toUpperCase();

      if (!code) {
        return res.status(400).json({ error: "Code requis" });
      }

      const docRef = db.collection("promo_codes").doc(code);

      const result = await db.runTransaction(async (transaction) => {
        const docSnap = await transaction.get(docRef);

        if (!docSnap.exists) {
          return "not_found";
        }

        const promo = docSnap.data();

        const estReserve =
          promo.status === "reserved" ||
          !!promo.reservedByUid ||
          !!promo.reservedCommandeId ||
          !!promo.reservedAttemptId ||
          !!promo.reservedPaymentIntentId;

        if (estReserve) {
          return "reserved";
        }

        if (promo.status === "used" || promo.usedAt || promo.usedByUid) {
          return "used";
        }

        transaction.update(docRef, {
          isActive: false,
          status: "disabled",
          updatedAt: new Date(),
        });

        return "disabled";
      });

      if (result === "not_found") {
        return res.status(404).json({ error: "Code promo introuvable" });
      }

      if (result === "reserved") {
        return res.status(409).json({
          error: "Ce code est réservé à un paiement en cours.",
        });
      }

      if (result === "used") {
        return res.status(409).json({
          error: "Ce code a déjà été utilisé.",
        });
      }

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "disable_promo",
        targetId: code,
        before: { isActive: true, status: "active" },
        after: { isActive: false, status: "disabled" },
      });

      console.log(`[ADMIN] Code promo désactivé : ${code}`);

      return res.json({
        success: true,
        code,
        disabled: true,
      });
    } catch (error) {
      console.error("[ADMIN] Erreur désactivation promo:", error);

      return res.status(500).json({
        error: "Impossible de désactiver le code promo",
      });
    }
  });

  // =====================================================
  // 🗑️ SUPPRESSION MANUELLE D'UN CODE PROMO (ADMIN)
  // =====================================================

  router.delete("/admin/promos/:code", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const code = String(req.params.code || "")
        .trim()
        .toUpperCase();

      if (!code) {
        return res.status(400).json({ error: "Code requis" });
      }

      const docRef = db.collection("promo_codes").doc(code);

      const result = await db.runTransaction(async (transaction) => {
        const docSnap = await transaction.get(docRef);

        if (!docSnap.exists) {
          return "not_found";
        }

        const promo = docSnap.data();

        const estReserve =
          promo.status === "reserved" ||
          !!promo.reservedByUid ||
          !!promo.reservedCommandeId ||
          !!promo.reservedAttemptId ||
          !!promo.reservedPaymentIntentId;

        if (estReserve) {
          return "reserved";
        }

        transaction.delete(docRef);

        return "deleted";
      });

      if (result === "not_found") {
        return res.status(404).json({
          error: "Code promo introuvable",
        });
      }

      if (result === "reserved") {
        return res.status(409).json({
          error:
            "Impossible de supprimer ce code : un paiement est encore en cours.",
        });
      }

      await logAdminAction(db, {
        actorUid: req.adminUid,
        action: "delete_promo",
        targetId: code,
        before: null,
        after: null,
        meta: { note: "suppression définitive" },
      });

      console.log(`[ADMIN] Code promo supprimé définitivement : ${code}`);

      return res.json({
        success: true,
        code,
        deleted: true,
      });
    } catch (error) {
      console.error("[ADMIN] Erreur suppression promo:", error);

      return res.status(500).json({
        error: "Impossible de supprimer le code promo",
      });
    }
  });

  return router;
}

module.exports = { creerRouteurAdminPromos };
