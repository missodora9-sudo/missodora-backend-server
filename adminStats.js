"use strict";

const STATUTS_CHIFFRE_AFFAIRES = Object.freeze(["payée", "expédiée", "livrée"]);

function chiffreAffairesDepuisCumulCentimes(totalCA) {
  const euros = Number(totalCA || 0) / 100;
  return Math.round(euros * 100) / 100;
}

module.exports = {
  STATUTS_CHIFFRE_AFFAIRES,
  chiffreAffairesDepuisCumulCentimes,
};
