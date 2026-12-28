const express = require("express");

function creerRouteurVerifyPromo({ db }) {
  const router = express.Router();

  // =====================================================
  // 🎁 CODES PROMOTIONNELS
  // =====================================================

  router.post("/verify-promo", async (req, res) => {
    const { code } = req.body;

    if (!code || typeof code !== "string") {
      return res.status(400).json({
        valid: false,
        reduction: 0,
        message: "Code promo manquant",
      });
    }

    if (!db) {
      return res.status(503).json({
        valid: false,
        reduction: 0,
        message: "Service de vérification indisponible",
      });
    }

    const upperCode = code.trim().toUpperCase();

    if (!upperCode) {
      return res.status(400).json({
        valid: false,
        reduction: 0,
        message: "Code promo manquant",
      });
    }

    try {
      const promoRef = db.collection("promo_codes").doc(upperCode);
      const promoSnap = await promoRef.get();

      if (!promoSnap.exists) {
        return res.json({
          valid: false,
          reduction: 0,
          message: "Code promo invalide",
        });
      }

      const promo = promoSnap.data();

      if (
        promo.isActive !== true ||
        promo.status === "used" ||
        promo.status === "reserved" ||
        promo.usedAt ||
        promo.usedByUid ||
        promo.reservedByUid
      ) {
        return res.json({
          valid: false,
          reduction: 0,
          message: "Ce code promo n’est plus disponible",
        });
      }

      if (promo.expiresAt) {
        const expDate = promo.expiresAt.toDate
          ? promo.expiresAt.toDate()
          : new Date(promo.expiresAt);

        if (Number.isNaN(expDate.getTime()) || expDate.getTime() < Date.now()) {
          return res.json({
            valid: false,
            reduction: 0,
            message: "Code promo expiré",
          });
        }
      }

      const reduction = Number(promo.reduction);

      if (!Number.isFinite(reduction) || reduction <= 0 || reduction >= 100) {
        return res.json({
          valid: false,
          reduction: 0,
          message: "Réduction du code promo invalide",
        });
      }

      return res.json({
        valid: true,
        reduction,
        message: `Code promo valide : ${reduction}% de réduction !`,
      });
    } catch (error) {
      console.error("[PROMO] Erreur vérification Firestore:", error);

      return res.status(500).json({
        valid: false,
        reduction: 0,
        message: "Impossible de vérifier ce code promo",
      });
    }
  });

  return router;
}

module.exports = { creerRouteurVerifyPromo };
