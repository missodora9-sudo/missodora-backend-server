const express = require("express");
const { AggregateField } = require("firebase-admin/firestore");
const {
  STATUTS_CHIFFRE_AFFAIRES,
  chiffreAffairesDepuisCumulCentimes,
} = require("../adminStats");

function creerRouteurAdminStats({ db, requireAdmin }) {
  const router = express.Router();

  // =====================================================
  // 📊 STATISTIQUES ADMIN
  // =====================================================

  router.get("/admin/stats", requireAdmin, async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: "Firestore indisponible" });
      }

      const commandes = db.collection("commandes");

      // Agrégations Firestore : count() et sum() côté serveur.
      // Aucun document n'est chargé en mémoire.
      const [
        totalAgg,
        payeesAgg,
        expedieesAgg,
        livreesAgg,
        annuleesAgg,
        enAttenteAgg,
        caAgg,
        usersAgg,
      ] = await Promise.all([
        commandes.count().get(),
        commandes.where("statut", "==", "payée").count().get(),
        commandes.where("statut", "==", "expédiée").count().get(),
        commandes.where("statut", "==", "livrée").count().get(),
        commandes.where("statut", "==", "annulée").count().get(),
        commandes
          .where("statut", "not-in", ["payée", "expédiée", "livrée", "annulée"])
          .count()
          .get(),
        commandes
          .where("statut", "in", STATUTS_CHIFFRE_AFFAIRES)
          .aggregate({
            totalCA: AggregateField.sum(
              "montantRecalcule",
            ),
          })
          .get(),
        db.collection("users").count().get(),
      ]);

      const chiffreAffaires = chiffreAffairesDepuisCumulCentimes(
        caAgg.data().totalCA,
      );

      return res.json({
        success: true,
        stats: {
          chiffreAffaires,
          commandesPayees: payeesAgg.data().count,
          commandesExpediees: expedieesAgg.data().count,
          commandesLivrees: livreesAgg.data().count,
          commandesAnnulees: annuleesAgg.data().count,
          commandesEnAttente: enAttenteAgg.data().count,
          totalCommandes: totalAgg.data().count,
          totalUtilisateurs: usersAgg.data().count,
        },
      });
    } catch (error) {
      console.error("[ADMIN] Erreur stats:", error);
      return res
        .status(500)
        .json({ error: "Impossible de charger les statistiques" });
    }
  });

  return router;
}

module.exports = { creerRouteurAdminStats };
