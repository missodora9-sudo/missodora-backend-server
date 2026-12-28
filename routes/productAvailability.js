const express = require("express");
const {
  lireCarteDisponibilite,
  disponibiliteProduit,
} = require("../productAvailability");

function creerRouteurProductAvailability({ db, allProducts }) {
  const router = express.Router();

  router.get("/products/availability", async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({
          error: "DISPONIBILITE_INDISPONIBLE",
          message: "La disponibilité des produits est indisponible.",
        });
      }

      const carte = await lireCarteDisponibilite(db);
      const products = allProducts.map((produit) => {
        const productId = String(produit.id);
        return {
          productId,
          disponible: disponibiliteProduit(carte, productId),
        };
      });

      return res.json({ products });
    } catch (error) {
      console.error("[DISPONIBILITE] Lecture publique impossible:", error);
      return res.status(503).json({
        error: "DISPONIBILITE_INDISPONIBLE",
        message: "La disponibilité des produits n’a pas pu être lue.",
      });
    }
  });

  return router;
}

module.exports = { creerRouteurProductAvailability };
