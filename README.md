# TBM Temps Reel

Site web pour suivre le reseau TBM (bus et tram de Bordeaux Metropole) en
temps reel : prochains passages a un arret, carte des vehicules d'une ligne,
liste des arrets d'une ligne avec les trams/bus en circulation places dessus.
Aucun backend, aucune installation : ca s'ouvre dans un navigateur comme
n'importe quel site, et ca s'installe comme une appli (PWA) sur telephone.

## Apercu

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/arrets-ligne.png" width="230" alt="Liste des arrets du Tram B avec ses deux branches et les trams en circulation places sur la ligne" /><br />
      <sub><b>Arrets d'une ligne</b> : branches, prochains passages, correspondances, trams en circulation avec leur numero</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/carte-ligne.jpeg" width="230" alt="Carte du Tram A centree sur une rame, avec l'onglet de ses prochains arrets" /><br />
      <sub><b>Carte d'une ligne</b> : vehicules en temps reel, prochains arrets d'une rame</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/tous-les-trams.jpeg" width="230" alt="Carte de tous les trams en circulation avec le recapitulatif par ligne" /><br />
      <sub><b>Tous les trams</b> : tout le reseau d'un coup d'oeil</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <img src="docs/screenshots/accueil.png" width="230" alt="Accueil : recherche d'arret et lignes en service" /><br />
      <sub><b>Accueil</b> : recherche d'arret, lignes en service</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/arret.png" width="230" alt="Tableau des prochains passages a Quinconces" /><br />
      <sub><b>Tableau d'un arret</b> : prochains passages, favori</sub>
    </td>
    <td></td>
  </tr>
</table>

## Fonctionnalites

### Arrets

- **Recherche d'arret** par nom, filtrable Tram / Bus.
- **Arrets a proximite** (geolocalisation), tries par distance.
- **Tableau des prochains passages** d'un arret (ligne, destination, heure),
  rafraichi toutes les 10 s.
- **Favoris** : etoile sur le tableau d'un arret (stockes dans le navigateur,
  pas de compte ni de synchronisation entre appareils).

### Lignes

L'accueil liste les lignes **en service en ce moment** (celles sans aucun
vehicule, comme les bus de nuit en journee, sont masquees). Toucher une ligne
ouvre sa carte ; le bouton **Arrets** bascule sur la liste de ses arrets, et
**Carte** revient a la carte.

**Carte d'une ligne**

- Trace de la ligne, arrets, et vehicules en temps reel, animes entre deux
  positions GPS.
- Filtre par sens (« → terminus »), bouton pour se recentrer sur sa position.
- Double-tap sur un vehicule : un onglet avec ses prochains arrets et heures
  prevues (plusieurs onglets possibles).
- Signalement d'un incident probable quand plusieurs vehicules sont a l'arret
  depuis plus de 5 minutes.

**Liste des arrets d'une ligne** (« thermometre », facon page Horaires
d'infotbm)

- Les arrets dans l'ordre, un onglet par sens, sur une ligne verticale a la
  couleur de la ligne.
- Les **vehicules en circulation places sur la ligne**, entre l'arret qu'ils
  viennent de quitter et le suivant (d'apres leur position GPS), avec leur
  numero de rame/bus et leur retard ou avance (`+3` en rouge, `-2` en bleu).
  Toucher un vehicule ouvre la carte centree dessus, avec ses prochains
  arrets.
- Pour chaque arret : les 2 prochains passages dans ce sens et les lignes en
  correspondance. Toucher un arret ouvre son tableau des passages.
- Les lignes a fourche sont decoupees en blocs « Branche ... » (ex. Tram B :
  France Alouette / Pessac Centre puis tronc commun a partir de Bougnard).

**Carte de tous les trams / tous les bus** (titre « Trams » ou « Bus » de
l'accueil) : tous les vehicules du mode choisi, avec un recapitulatif par
ligne.

### Divers

- L'URL suit l'ecran affiche (arret, ligne, sens, position de la carte,
  vehicules suivis) : un rechargement ou un lien partage rouvre exactement la
  meme vue.
- Installable sur l'ecran d'accueil (PWA), theme clair/sombre automatique.

## Sources des donnees

Tout est appele **directement depuis le navigateur** (les API envoient des
en-tetes CORS permissifs), avec la cle publique partagee
`opendata-bordeaux-metropole-flux-gtfs-rt`, sans inscription.

**SIRI-Lite** (JSON) de Bordeaux Metropole, documente sur
[transport.data.gouv.fr](https://transport.data.gouv.fr/datasets/offres-de-services-bus-tram-et-scolaire-au-format-gtfs-netex-gtfs-rt-siri-lite)
-- client dans `js/tbmApi.js` :

- `stoppoints-discovery.json` : les ~5200 points d'arret, leurs lignes et
  coordonnees (cache 24 h).
- `lines-discovery.json` : lignes (code, nom, sens et destinations) (cache 24 h).
- `stop-monitoring.json?MonitoringRef=<arret>` : prochains passages a un arret.
- `estimated-timetable.json?LineRef=<ligne>&DirectionRef=<0|1>` : chaque
  course d'un sens en cours ou prevue dans l'heure, avec la liste ordonnee de
  ses arrets et les heures prevues/estimees. C'est ce qui donne l'ordre des
  arrets de la page Arrets.

**GTFS-RT** (protobuf, decode avec protobufjs) :

- `gtfsfeed/vehicles/bordeaux` : position de chaque vehicule
  (`js/vehiclePositions.js`).
- `gtfsfeed/realtime/bordeaux` : prochains arrets et heures prevues d'une
  course (`js/tripUpdates.js`).

Le `trip_id` GTFS-RT d'un vehicule est le meme identifiant que la course SIRI
(`bordeaux:ServiceJourney:<trip_id>:LOC`), et son `direction_id` le meme que le
`DirectionRef` SIRI : c'est ce qui permet de placer un vehicule sur la liste
des arrets avec son retard.

**Open data Bordeaux Metropole** (jeu `sv_chem_l`) : trace des lignes pour la
carte (`js/lineShapes.js`). Une partie du reseau y est encore rangee sous les
anciens numeros de ligne, corriges par `js/lineShapeOverrides.js`.

### Comment est construite la liste des arrets

La liste des arrets SIRI n'est pas ordonnee, d'ou le passage par
`estimated-timetable` (`js/lineStops.js`) :

1. Les courses d'un sens sont regroupees par suite d'arrets ; une suite
   contenue dans une plus longue (course partielle, depart du depot) est
   fusionnee dedans.
2. Les arrets sont identifies par leur nom plutot que par quai : un terminus a
   souvent un quai d'arrivee distinct du quai de passage (Claveau,
   Hippodrome...), ce qui creerait sinon de fausses branches d'un seul arret.
3. Les suites restantes sont fusionnees en un graphe, puis decoupees en
   segments (tronc commun, branches de depart/arrivee, variantes) ranges dans
   l'ordre du trajet.

**Limite** : seules les courses en cours ou prevues dans l'heure sont
connues. Pour qu'une branche sans service a ce moment-la (le soir, un jour de
greve...) reste affichee, les suites vues lors des visites precedentes sont
memorisees 7 jours dans le navigateur ; elles apparaissent grisees avec « pas
de service en ce moment ». La nuit, sans course ni visite precedente, la page
affiche un message au lieu de la liste. Les noms de commune ne sont pas
disponibles dans ces flux.

## Architecture

```
index.html              page unique (ecrans : recherche, tableau, favoris,
                        carte, arrets d'une ligne)
css/style.css           mise en page mobile-first, theme clair/sombre
manifest.json, sw.js    PWA : installation + cache de l'app (network-first)
js/
  app.js                cablage DOM / UI : ecrans, cartes Leaflet, rafraichissements
  tbmApi.js             client SIRI-Lite (fetch + cache localStorage)
  lineStops.js          ordre des arrets, branches, placement des vehicules
  vehiclePositions.js   flux GTFS-RT positions vehicules
  tripUpdates.js        flux GTFS-RT prochains arrets d'une course
  vehicleMotion.js      animation/estimation de position entre deux fixes GPS
  lineShapes.js         traces des lignes (open data)
  lineShapeOverrides.js correspondances anciens/nouveaux numeros de ligne
  geoBounds.js          distances, filtres de coordonnees aberrantes
  favorites.js          favoris dans localStorage
  quartiers.js          noms de quartiers affiches sur la carte
tests/                  tests unitaires Node
tools/                  enregistrement et analyse du flux (voir plus bas)
```

`js/app.js` est le seul fichier qui manipule le DOM ; tous les autres modules
de `js/` sont purs (aucune dependance au DOM), donc testables avec Node
directement.

## Lancer le site en local

Aucune installation ni build requis, juste servir les fichiers statiques
(l'ouverture directe en `file://` casse les modules JS) :

```bash
python3 -m http.server 8080
# ou : npx serve
```

Puis ouvrir http://localhost:8080/ dans un navigateur (Ctrl+Maj+R pour etre
sur d'avoir la derniere version). Pour tester sur un telephone du meme reseau
Wi-Fi : `http://<ip-du-pc>:8080/`.

Voir aussi [DEV_LOCAL.md](DEV_LOCAL.md) pour le setup VSCode + Claude Code.

## Lancer les tests

```bash
npm install          # une fois (protobufjs, pour les tests GTFS-RT)
node --test tests/*.test.mjs
```

Les tests couvrent tous les modules purs de `js/` (parsing SIRI-Lite et
GTFS-RT, construction de la liste des arrets et placement des vehicules,
animation, traces, favoris) et `tools/lib/serviceSession.mjs`, avec le reseau
et `localStorage` mockes.

## Mettre le site en ligne

Fichiers 100% statiques, hebergeables n'importe ou. Avec ce depot GitHub,
le plus simple est **GitHub Pages** :

1. Dans les parametres du repo : **Settings > Pages**, deployer depuis la
   branche souhaitee (racine du depot).
2. Ouvrir l'URL fournie par GitHub Pages sur n'importe quel appareil
   (iPhone, Android, ordinateur...).

Pour l'installer comme une appli : sur iPhone, Safari > Partager > « Sur
l'ecran d'accueil » ; sur Android, menu de Chrome > « Installer l'application ».

**Important** : a chaque modification d'un fichier de l'app, incrementer
`CACHE_VERSION` dans `sw.js`, sinon les appareils ou l'app est installee
gardent l'ancienne version en cache.

## Outils d'enregistrement et d'analyse du trafic

En dehors du site, `tools/` contient de quoi archiver le flux temps reel et
l'analyser :

- [`tools/record-feed.mjs`](tools/README.md) : enregistre en continu les
  positions des vehicules, les retards par course et les perturbations,
  decoupes par session de service.
- [`tools/hass-addon/`](tools/hass-addon/README.md) : add-on Home Assistant
  pour faire tourner l'enregistreur en permanence sur un Raspberry Pi.
- [`tools/analyzer/`](tools/analyzer/README.md) : tableau de bord trafic
  (Python/DuckDB) a partir des sessions enregistrees -- vitesses, carte de
  trafic par creneau, ponctualite, jours feries / vacances scolaires.

## Pistes d'evolution

- Afficher les perturbations en cours (flux GTFS-RT alertes / SIRI
  `general-message.json`) sur le tableau d'un arret et la page d'une ligne.
- Liste complete des arrets d'une ligne meme hors service (a partir du GTFS
  statique), avec les noms de commune.
- Horaires theoriques d'un arret au-dela de l'heure qui vient.
