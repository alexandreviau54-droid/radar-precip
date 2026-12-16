# Radar des precipitations

Carte des precipitations en direct, animee, pensee pour le telephone.

Deux sources, au choix dans l application :

- **Canada 1 km** - composite radar nord-americain d Environnement et
  Changement climatique Canada (service GeoMet, WMS). Une image aux
  6 minutes, couches pluie et neige superposees, echelle officielle en
  mm/h et cm/h.
- **Monde** - mosaique RainViewer. Une image aux 10 minutes, couverture
  mondiale, echelle continue sans seuils publies.

Fond de carte : Esri World Dark Gray. Les reperes sont des aerodromes
(codes OACI), coordonnees issues d OurAirports.

Aucune cle d API, aucun compte, aucun serveur : la page appelle
directement les services publics depuis le navigateur. Les seules
donnees conservees sont des preferences d affichage, dans le navigateur
du visiteur.

Page statique : HTML, CSS, JavaScript et Leaflet 1.9.4 embarque.
