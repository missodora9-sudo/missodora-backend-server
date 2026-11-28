// data/prixParContenance.js
// PRIX PAR CONTENANCE — PARFUMS 💎

const prixParContenance = {
  // AZZARO
  "SILVER BLACK": { "100ml": 50 },
  "CHROME": { "200ml": 65 },
  "CHROME LEGEND": { "125ml": 50 },
  "NOW": { "80ml": 60 },
  "CHROME SPORT": { "100ml": 50 },
  "L'EAU": { "100ml": 45 },
  "ELIXIR": { "100ml": 50 },
  "CLASSIC (Flacon Marron)": { "100ml": 50, "200ml": 65 },
  "VISIT HOMME": { "100ml": 40 },
  "WANTED BY NIGHT": { "100ml": 70 },
  "MOST WANTED PARFUM": { "100ml": 70 },
  "MOST WANTED EAU DE PARFUM INTENSE": { "100ml": 70 },
  "WANTED": { "100ml": 60 },
  "WANTED GIRL": { "80ml": 65 },

  // ARMANI
  "AQUA DI GIO HOMME": { "100ml": 65, "200ml": 90 },
  "STRONGHER THAN YOU": { "100ml": 65, "150ml": 90 },
  "CODE HOMME LE PARFUM": { "75ml": 75, "125ml": 95 },
  "EMPORIO HOMME": { "100ml": 65 },
  "DIAMOND HOMME": { "100ml": 65 },
  "SI PASSIONE": { "50ml": 65 },
  "ARMANI SI PASSIONE": { "150ml": 100 },
  "EMPORIO DIAMONDS FEMME": { "100ml": 75 },
  "EMPORIO FEMME": { "100ml": 90 },
  "AQUA DI GIO ESSENZA FEMME": { "50ml": 70 },
  "SI FEMME": { "100ml": 85 },
  "SI": { "150ml": 110 },
  "CODE FEMME": { "50ml": 65 },
  "IN LOVE WITH YOU": { "100ml": 80 },
  "MY WAY": { "90ml": 95 },
  "BECAUSE IT'S YOU": { "100ml": 100 },

  // BURBERRY
  "MR BURBERRY": { "100ml": 60 },
  "BRIT HOMME": { "100ml": 50 },
  "LONDON HOMME": { "100ml": 50 },
  "WEEK END HOMME": { "100ml": 50 },
  "BRIT FEMME": { "50ml": 45, "100ml": 60 },
  "LONDON FEMME": { "100ml": 60 },
  "WEEK END FEMME": { "100ml": 50 },
  "BODY FEMME": { "60ml": 100 },
  "HER INTENSE": { "100ml": 80 },
  "TOUCH FEMME": { "50ml": 40 },
  "BURBERRY BRIT SHEER FEMME": { "100ml": 55 },
  "MY BURBERRY FEMME": { "90ml": 80 },
  "MY BURBERRY BLACK": { "50ml": 65, "90ml": 90 },
  "MY BURBERRY BLUSH": { "50ml": 65 },

  // BULGARI
  "MAN": { "100ml": 90 },
  "OMNIA AMETHISTE": { "65ml": 55 },
  "OMNIA CORAL": { "65ml": 55 },
  "MON JASMIN NOIR FEMME": { "90ml": 90 },

  // OUD DE DUBAI
  "DUBAI OUD ROYAL": { "30ml": 59.99, "50ml": 99.99, "100ml": 149.99 },
  "MIDNIGHT OUD NOIR": { "50ml": 109.99, "100ml": 159.99 },
  "OUD SAHARA": { "50ml": 99.99, "100ml": 139.99 },
  "AL KHALEEJ OUD": { "15ml": 129.99, "30ml": 249.99 },

  // GOLD DE DUBAI
  "DUBAI GOLD ELIXIR": { "50ml": 109.99, "100ml": 179.99 },
  "BURJ KHALIFA GOLD": { "100ml": 199.99 },
  "DESERT GOLD": { "50ml": 109.99, "100ml": 169.99 },

  // DESERT DE DUBAI
  "DESERT NIGHT": { "50ml": 105.5, "100ml": 155.5 },
  "SAHARA WINDS": { "100ml": 134.99 },
  "OASIS SECRET": { "50ml": 99.99, "100ml": 149.99 },

  // ROYAL DE DUBAI
  "ROYAL BOUQUET": { "50ml": 142.99, "100ml": 192.99 },
  "EMIRI": { "30ml": 299.99 },
  "SHEIKH": { "100ml": 189.99 }
};

// ===================== FONCTIONS UTILITAIRES =====================

// Obtenir le prix d'un produit selon sa contenance
const getPrixByProduitEtContenance = (nomProduit, contenance) => {
  const prixContenances = prixParContenance[nomProduit];
  if (!prixContenances) return 0;

  // Chercher la contenance exacte
  if (prixContenances[contenance]) return prixContenances[contenance];

  // Chercher une correspondance partielle
  for (const key of Object.keys(prixContenances)) {
    if (key.includes(contenance) || contenance.includes(key)) {
      return prixContenances[key];
    }
  }

  // Si rien n'est trouvé, retourner le premier prix disponible
  const firstKey = Object.keys(prixContenances)[0];
  return prixContenances[firstKey] || 0;
};

// Obtenir le prix minimum
const getPrixMinimum = (nomProduit) => {
  const prixContenances = prixParContenance[nomProduit];
  if (!prixContenances) return null;
  return Math.min(...Object.values(prixContenances));
};

// Obtenir toutes les contenances disponibles
const getContenancesDisponibles = (nomProduit) => {
  const prixContenances = prixParContenance[nomProduit];
  if (!prixContenances) return ["100ml"];
  return Object.keys(prixContenances);
};

// Obtenir tous les prix par contenance
const getPrixParContenance = (nomProduit) => {
  return prixParContenance[nomProduit] || { "100ml": 0 };
};

module.exports = {
  prixParContenance,
  getPrixByProduitEtContenance,
  getPrixMinimum,
  getContenancesDisponibles,
  getPrixParContenance,
};