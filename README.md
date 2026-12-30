# Analityka karciana by Crusty

Zaawansowany system analizy turniejowej na żywo oraz silnik decyzyjny dla graczy turniejowych **Disney Lorcana TCG** / Cyberpunk (zintegrowany z platformą Ravensburger Play / Melee). 

Aplikacja nie tylko prezentuje oficjalną i dynamiczną tabelę wyników live, ale przede wszystkim analizuje układ tabeli, **oblicza tiebreakery przeciwników (OMWP, GWP)** oraz wykorzystuje **symulację Monte Carlo**, aby wyznaczyć optymalną strategię gracza **nawet na 2 do 3 rund do przodu**.

---

## 📑 Spis Treści
1. [Mechanika Tiebreakerów w Disney Lorcana](#-mechanika-tiebreakerów-w-disney-lorcana)
   - [Punkty Meczowe (Match Points)](#punkty-meczowe-match-points)
   - [OMWP (Opponent Match Win Percentage)](#omwp-opponent-match-win-percentage)
   - [GWP (Game Win Percentage)](#gwp-game-win-percentage)
   - [OGWP (Opponent Game Win Percentage)](#ogwp-opponent-game-win-percentage)
   - [Tryby Cutu: Hard Cut vs Soft Cut](#tryby-cutu-hard-cut-vs-soft-cut)
2. [Świadomość Liczby Rund i Stanu Meczu (Round Awareness)](#-świadomość-liczby-rund-i-stanu-meczu-round-awareness)
   - [Wykrywanie całkowitej liczby rund](#wykrywanie-całkowitej-liczby-rund)
   - [Analiza statusu bieżącego stołu](#analiza-statusu-bieżącego-stołu)
   - [Licznik pozostałych meczów (`matchesLeft`)](#licznik-pozostałych-meczów-matchesleft)
3. [Architektura Silnika Symulacji Monte Carlo](#-architektura-silnika-symulacji-monte-carlo)
   - [Pobieranie stanu turnieju i zamrażanie zakończonych stołów](#1-pobieranie-stanu-turnieju-i-zamrażanie-zakończonych-stołów)
   - [Symulacja przyszłych rund Swiss](#2-symulacja-przyszłych-rund-swiss)
   - [Dynamiczna ewolucja OMWP w czasie](#3-dynamiczna-ewolucja-omwp-w-czasie)
   - [Psychologia graczy: Intentional Draw (ID) na wysokich stołach](#4-psychologia-graczy-intentional-draw-id-na-wysokich-stołach)
4. [Obliczanie Najlepszej Strategii na 2 i 3 Rundy do Przodu](#-obliczanie-najlepszej-strategii-na-2-i-3-rundy-do-przodu)
   - [Przewidywany cut (`forecast.js`)](#przewidywany-cut-forecastjs)
   - [Analiza ścieżek wielorundowych (Multi-Round Scenarios)](#analiza-ścieżek-wielorundowych-multi-round-scenarios)
   - [Drzewo decyzyjne i rekomendacje taktyczne](#drzewo-decyzyjne-i-rekomendacje-taktyczne)
5. [Teoria Gier: Wzajemna Analiza Stołu i Asymetria ID](#-teoria-gier-wzajemna-analiza-stołu-i-asymetria-id)
   - [Obopólny Złoty Remis (Mutual Safe ID)](#obopólny-złoty-remis-mutual-safe-id)
   - [Asymetria Stołu (Table Asymmetry)](#asymetria-stołu-table-asymmetry)
   - [Pułapka Remisu (Tie Trap)](#pułapka-remisu-tie-trap)
6. [Architektura Techniczna i Przepływ Danych](#-architektura-techniczna-i-przepływ-danych)
7. [Instalacja i Uruchomienie](#-instalacja-i-uruchomienie)

---

## 🧮 Mechanika Tiebreakerów w Disney Lorcana

W turniejach Disney Lorcana (oraz w systemie Ravensburger Play / Melee) o kolejności w tabeli decydują cztery hierarchiczne kryteria:

```mermaid
graph TD
    A["1. Match Points (Punkty meczowe)"] -->|Remis punktowy| B["2. OMWP (Opponent Match Win %)"]
    B -->|Remis OMWP| C["3. GWP (Game Win %)"]
    C -->|Remis GWP| D["4. OGWP (Opponent Game Win %)"]
```

### Punkty Meczowe (Match Points)
Każdy mecz w fazie Swiss przyznaje punkty według reguły:
- **Zwycięstwo (Win)**: `3 punkty`
- **Remis (Tie / Intentional Draw / Unintentional Draw)**: `1 punkt`
- **Porażka (Loss)**: `0 punktów`

### OMWP (Opponent Match Win Percentage)
Główny wskaźnik pomocniczy rozstrzygający remisy punktowe. Określa siłę przeciwników, z którymi mierzył się dany gracz.

#### Zasada "Floor 33%" (Dolny Limit)
Zgodnie z oficjalnymi zasadami turniejowymi, procent wygranych żadnego przeciwnika nie może spaść poniżej **33% (0.33)**. Oznacza to, że rywal, który przegrał wszystkie mecze (0-4) lub wycofał się z turnieju (drop), jest wliczany jako $0.33$, a nie $0.0000$. Chroni to gracza przed drastyczną karą za wylosowanie słabszego przeciwnika w pierwszych rundach.

Wzór na wskaźnik meczowy przeciwnika $i$:
$$MWP_i = \max\left(0.33, \frac{\text{Punkty Meczu Rywala}_i}{3 \times \text{Liczba Rozegranych Rund}}\right)$$

Wzór na OMWP gracza:
$$OMWP = \frac{1}{K} \sum_{i=1}^{K} MWP_i$$
*(gdzie $K$ to liczba unikalnych przeciwników, z którymi gracz grał).*

### GWP (Game Win Percentage)
Drugi tiebreaker, stosowany przy równych punktach i identycznym OMWP. Określa stosunek wygranych pojedynczych partii (gier) w meczach (np. wygrana meczu wynikiem 2-0 daje 100% GWP, a 2-1 daje 66.7% GWP). Tutaj również stosuje się minimalny próg $33\%$.

### OGWP (Opponent Game Win Percentage)
Trzeci tiebreaker, stosowany gdy gracze mają identyczne punkty meczowe, identyczny OMWP oraz identyczny GWP. Określa średnią ze wskaźników Game Win Percentage (GWP) wszystkich przeciwników danego gracza:

$$OGWP = \frac{1}{K} \sum_{i=1}^{K} \max\left(0.33, GWP_{opp, i}\right)$$

Wskaźnik ten mierzy, jak trudne i zacięte gry toczyli Twoi rywale. Każdy rywal jest uwzględniany z minimalnym progiem ochronnym $33\%$. Choć decyduje o awansie rzadziej niż punkty i OMWP, na turniejach z setkami graczy (np. oficjalne turnieje Lorcana Challenge) różnice ułamków procenta w OGW% potrafią przesądzić o wejściu do Top 8 lub Top 64!

### Tryby Cutu: Hard Cut vs Soft Cut
System pozwala wybrać regułę awansu do fazy pucharowej:
- **Twardy Cut (`hard` - np. ME 2)**: Do fazy pucharowej wchodzi ściśle określona liczba graczy (np. dokładnie Top 4 lub Top 8). Przy równych punktach na granicy odcięcia o awansie decydują ułamki procenta **OMWP / GWP / OGWP**.
- **Miękki Cut (`soft` - np. ME 1)**: Do Cutu kwalifikują się wszyscy gracze, którzy uzyskali taką samą liczbę punktów jak gracz na ostatnim premiowanym miejscu (Top X + ties).

---

## ⏱️ Świadomość Liczby Rund i Stanu Meczu (Round Awareness)

Jednym z najważniejszych elementów algorytmu jest **pełna świadomość kontekstu turnieju**. Silnik nie generuje statycznych porad — dynamicznie dostosowuje obliczenia do tego, w jakim momencie turnieju znajduje się gracz.

```mermaid
flowchart LR
    A["Pobranie danych API"] --> B{"Czy mecz gracza<br/>w bieżącej rundzie zakończony?"}
    B -->|TAK| C["matchesLeft = totalRounds - activeRound<br/>Punkty bazowe = livePoints (z doliczonym wynikiem)"]
    B -->|NIE / W TOKU| D["matchesLeft = 1 + (totalRounds - activeRound)<br/>Punkty bazowe = punkty przed rundą"]
    C --> E["Kalkulacja strategii na 1, 2 lub 3 rundy"]
    D --> E
```

### Wykrywanie całkowitej liczby rund
Liczba rund fazy Swiss (`totalRounds`) jest ustalana na dwa sposoby:
1. Bezpośrednio z konfiguracji faz turnieju w API Ravensburgera (`tournament_phases[].rounds`).
2. W razie braku tych danych w API — automatycznie z oficjalnej tabeli Swiss wg liczby zarejestrowanych uczestników:
   - **≤ 8 graczy**: 3 rundy
   - **9–16 graczy**: 4 rundy
   - **17–32 graczy**: 5 rund
   - **33–64 graczy**: 6 rund
   - **65–128 graczy**: 7 rund
   - **129–226 graczy**: 8 rund
   - **227+ graczy**: 9 rund

### Analiza statusu bieżącego stołu
W funkcji [`runLiveTieSimulation`](file:///c:/xampp/htdocs/lorcana-analitics/app.js#L1198) algorytm bada status meczu wybranego gracza:
- Sprawdza flagi `status === 'COMPLETE'`, obecność zwycięzcy (`winnerId`) oraz wynik w gemach (`games_won_by_winner`).
- **Inteligentna synchronizacja rund (`standingsRound` vs `activeRound`)**: Jeśli oficjalna tabela z API została już wygenerowana dla bieżącej lub późniejszej rundy (`standingsRound >= activeRound`) bądź turniej jest oznaczony jako zakończony, punkty w tabeli zawierają już komplet wyników. Silnik automatycznie wie, że nie należy doliczać delty na żywo, co zapobiega zdublowaniu punktów z ostatniej rundy przy przeglądaniu turniejów historycznych!
- **Jeśli mecz w rundzie live się zakończył**: ustala stałą deltę punktową (`targetFixedRoundDelta` = +3 za win, +1 za remis, +0 za loss) i odejmuje bieżącą rundę z puli pozostałych spotkań.
- **Jeśli mecz wciąż trwa**: runda bieżąca jest traktowana jako aktywny, nierozstrzygnięty mecz.

### Licznik pozostałych meczów (`matchesLeft`)
Zmienna `matchesLeft` definiuje horyzont decyzyjny:
$$\text{matchesLeft} = \begin{cases} \text{totalRounds} - \text{currentRound} & \text{jeśli mecz w bieżącej rundzie jest zakończony} \\ 1 + (\text{totalRounds} - \text{currentRound}) & \text{jeśli mecz w bieżącej rundzie trwa} \end{cases}$$

Dzięki temu algorytm dokładnie wie:
- Kiedy jesteśmy w **ostatniej rundzie** (`matchesLeft === 1`) — bezpośrednia walka o "Win & In" lub pojedynczy Intentional Draw.
- Kiedy do końca zostały **2 rundy** (`matchesLeft === 2`) — możliwość zbadania podwójnego remisu (`2x ID`) lub kombinacji Win + Draw.
- Kiedy pozostały **3 lub więcej rund** (`matchesLeft >= 3`) — kalkulacja wymaganych zwycięstw i prognozowanie ostatecznego progu punktowego (Bubble Score).

---

## 🎲 Architektura Silnika Symulacji Monte Carlo

Aby obliczyć szanse awansu, algorytm przeprowadza **600 pełnych iteracji turnieju Monte Carlo** (`SIM_COUNT = 600`) przy każdym odświeżeniu danych.

### 1. Pobieranie stanu turnieju i zamrażanie zakończonych stołów
W każdej iteracji tworzona jest wirtualna tablica graczy (`simBoard`):
- Gracze, których mecze w bieżącej rundzie już się zakończyły, mają na sztywno przypisane punkty z API (`fixedMatchDeltas`).
- Stoły, które wciąż grają, podlegają losowaniu z realistycznym rozkładem prawdopodobieństw opartym na specyfice gry Lorcana:
  - **8%** szansa na remis (Unintentional Draw z powodu limitu czasu)
  - **46%** szansa na wygraną Gracza 1
  - **46%** szansa na wygraną Gracza 2

### 2. Symulacja przyszłych rund Swiss
Dla każdej przyszłej rundy $r$ od $\text{currentRound} + 1$ do $\text{totalRounds}$:
1. **Sortowanie szwajcarskie**: Tablica jest sortowana według punktów malejąco (z drobną losową permutacją rozstrzygającą remisy).
2. **Parowanie w koszykach punktowych**: Gracz z miejsca 1 gra z miejscem 2, miejsce 3 z miejscem 4 itd.
3. **Rejestracja par**: Każdy nowy przeciwnik jest dodawany do listy rywali danego gracza (`p.opponents.push(oppId)`).

### 3. Dynamiczna ewolucja OMWP w czasie
Najczęstszym błędem prostych kalkulatorów jest założenie, że OMWP jest stałe. W rzeczywistości OMWP zmienia się z każdą rundą, ponieważ:
- Wszyscy dotychczasowi rywale grają kolejne mecze (zmieniają swoje punkty).
- W każdej kolejnej rundzie gracz otrzymuje nowego rywala, który wnosi swoje MWP do średniej.

Nasz algorytm modeluje to za pomocą ważenia historycznego:
$$MWP_{opp, r} = \max\left(0.33, \frac{\text{punkty rywala w symulacji}}{3 \times \text{rundy rozegrane przez rywala}}\right)$$
$$\text{finalOmwp} = \frac{(\text{baseOmwp} \times \text{baseWeight}) + \sum MWP_{opp}}{\text{baseWeight} + \text{nowi rywale}}$$
*(gdzie $\text{baseWeight} = \max(1, \text{currentRound} - 1)$).*

### 4. Psychologia graczy: Intentional Draw (ID) na wysokich stołach
W turniejach karcianych gracze na szczycie tabeli w ostatniej rundzie nie grają meczu, jeśli remis gwarantuje awans obu stronom.

Algorytm uwzględnia to zachowanie:
```javascript
const isFinalRound = (r === totalRounds);
const bothCanID = isFinalRound && (p1.points >= projectedFinalBubble && p2.points >= projectedFinalBubble);

if (bothCanID && Math.random() < 0.75) {
    p1.points += 1;
    p2.points += 1;
}
```
Jeżeli obaj sparowani gracze w rundzie finałowej przekraczają szacowany próg wejścia, symulacja z prawdopodobieństwem **75%** przypisuje im obopólny remis (`ID`), co doskonale odzwierciedla realia stołów 1–4 na dużych turniejach.

---

## 🎯 Obliczanie Najlepszej Strategii na 2 i 3 Rundy do Przodu

Algorytm nie ogranicza się do oceny "co da remis w tym meczu". Analizuje całe drzewo scenariuszy wielorundowych.

### Przewidywany cut (`forecast.js`)
Cały turniej jest rozgrywany do końca swissa tysiące razy: z prawdziwymi parami tej rundy, wpisanymi wynikami i umawianymi remisami przy bezpiecznych stołach. Z tego wychodzi najczęstszy próg w punktach, jego szansa oraz szansa i miejsce każdego gracza. Liczenie idzie w tle (`forecast-worker.js`) i powtarza się po każdym nowym wyniku.

Domyślny cut: DLC z top cutem to top 32 i wszyscy z tyloma samymi punktami, DLC bez top cutu to top 8, Set Champ to top 4 przy 9–16 graczach i top 8 od 17. Reszta bierze ustawienie z `/admin`. Własny wybór zapisuje się w przeglądarce osobno dla każdego turnieju.

W ostatniej rundzie DLC strona podaje, ile stołów na granicy musi zagrać bez remisu, żeby cut nie wzrósł, i czy wystarczą do tego sami Polacy.

---

## 🤝 Teoria Gier: Wzajemna Analiza Stołu i Asymetria ID

Wielu graczy popełnia błąd pytając: *"Czy opłaca mi się wziąć remis?"*. Poprawne pytanie brzmi: **"Czy MNIE opłaca się wziąć remis ORAZ czy MOJEMU RYWALOWI opłaca się przyjąć propozycję?"**.

Algorytm bada sytuację obu graczy przy danym stole (`targetPlayer` vs `myOpponent`):

### Obopólny Złoty Remis (Mutual Safe ID)
- **Warunek**: `chanceDoubleTie >= 85%` ORAZ `oppChanceDoubleTie >= 85%` (lub `chanceTie >= 85%` i `oppChanceTie >= 85%` w ostatniej rundzie).
- **Rekomendacja**: 🟢 **Zielony baner bezpieczeństwa**. Obaj gracze mają identyczny interes matematyczny. Złożenie propozycji ID kończy się natychmiastową akceptacją, gwarantując obu stronom awans bez ryzyka losowej porażki.

### Asymetria Stołu (Table Asymmetry)
- **Warunek**: Gracz ma wysokie szanse po remisie (`chanceTie >= 70%`), ale rywal ma niskie szanse (`oppChanceTie < 50%`).
- **Przyczyna**: Rywal ma gorsze OMWP lub o 1 punkt mniej w tabeli. Remis da mu np. 9. miejsce (tuż pod kreską), podczas gdy wygrana daje pewny awans.
- **Rekomendacja**: 🟠 **Pomarańczowy baner ostrzegawczy**. Choć gracz chciałby remisu, **rywal prawie na pewno odrzuci propozycję**, ponieważ matematyka zmusza go do walki o 3 punkty. Gracz musi mentalnie i strategicznie przygotować się do pełnego meczu.

### Pułapka Remisu (Tie Trap)
- **Warunek**: `chanceTie < 50%`, a `chanceWin >= 80%`.
- **Zjawisko**: Gracz znajduje się w strefie *Bubble*. Dodanie 1 punktu za remis sprawi, że wyprzedzą go zwycięzcy niższych stołów (którzy zgarną po 3 punkty).
- **Rekomendacja**: 🔴 **Czerwony baner zakazu remisu**. Propozycja remisu w tej sytuacji jest błędem taktycznym eliminującym gracza z turnieju.

---

## 🏗️ Architektura Techniczna i Przepływ Danych

System działa w modelu hybrydowym (PHP backend jako proxy/cache + JavaScript w przeglądarce):

```mermaid
sequenceDiagram
    autonumber
    actor U as Użytkownik / Gracz
    participant UI as Interfejs (index.html)
    participant JS as Silnik Analityczny (app.js)
    participant PHP as Proxy API & Cache (api.php)
    participant API as Ravensburger Play API

    U->>UI: Wpisanie Event ID i kliknięcie "Śledź Live"
    UI->>JS: startTracking() (interwał co 20s)
    JS->>PHP: fetch("api.php?eventId=XYZ")
    alt Cache < 15 sek
        PHP-->>JS: Zwróć plik cache_XYZ.json
    else Cache wygasł
        PHP->>API: GET /events/{id}/, /standings/, /matches/
        API-->>PHP: JSON (runda, parowania, oficjalna tabela)
        PHP->>PHP: Zapisz cache_XYZ.json
        PHP-->>JS: Zagregowany JSON turnieju
    end
    JS->>JS: processPairings() & processStandings()
    JS->>JS: Obliczenie tabeli LIVE (punkty bazowe + delty ze skończonych stołów)
    U->>UI: Wybór gracza (wyszukiwarka lub klik w wiersz)
    JS->>JS: runLiveTieSimulation() (600 iteracji Monte Carlo)
    JS->>UI: Wyświetlenie ścieżek wielorundowych, szans % i rekomendacji
```

### Pliki w projekcie:
- [`api.php`](file:///c:/xampp/htdocs/lorcana-analitics/api.php): Bezpieczny backend komunikujący się z API Cloudflare Hydraproxy Ravensburgera. Pobiera parowania wszystkich rozegranych rund (`roundsMatches`), autoryzację tokenem oraz obsługuje 15-sekundowy cache zapytań cURL.
- [`app.js`](file:///c:/xampp/htdocs/lorcana-analitics/app.js): Główny silnik aplikacji. Odpowiada za:
  - Przeliczanie punktacji na żywo (`livePoints`).
  - Wyliczanie tiebreakerów OMWP i GWP.
  - Wykonywanie symulacji Monte Carlo [`runLiveTieSimulation`](file:///c:/xampp/htdocs/lorcana-analitics/app.js#L1198).
  - Filtrowanie polskich zawodników (flagi, emoji gór/szczura, tagi teamów `GPL`, `M7`, `OSA`, `LV`, `Q2W` itd.).
  - Etykiety stanu awansu (`getCutStatusBadge`) i filtry statusów.
  - Inspektora tiebreakerów OMWP (`openOmwpInspector`) z analizą rywali i reguły floor 33.3%.
  - Symulator parowań szwajcarskich na kolejną rundę (`recalculateNextRoundPairingsPredictor`).
- `forecast.js`, `forecast-worker.js`: przewidywany cut, szanse graczy, stoły do zagrania, meta dni DLC.
- `live-cut.js`: ekran cutu, „remis czy gra”, lista Polaków i meta. Bierze dane z `app.js`, a liczby z `forecast.js`.
- `styles.css`: wygląd strony głównej i `/tests`.
- `index.html`: układ strony.
- `history.html`, `history.js`: strona „Historia”: minione rundy, tabela po każdej rundzie, meta z wyników i wszystkie mecze gracza.
- `lib/archive.php`: archiwum turniejów w katalogu `archive/` na serwerze (poza gitem i poza zasięgiem przeglądarki).

### Archiwum turniejów
- Turniej zapisuje się sam przy każdym odświeżeniu. Zakończone rundy zostają na stałe, bo czyszczenie `cache_*` ich nie rusza.
- Starsze turnieje dogrywa się w `/admin`, w karcie „Archiwum turniejów”: po numerze, linku z Play Hub albo Melee.
- Metę widać tylko tam, gdzie Play Hub albo Melee podaje talie. Procent wygranych jest bez remisów i bez meczów dwóch takich samych talii.
- Tabela po rundzie jest liczona z wyników, a po ostatniej rundzie jest oficjalna.
- Kopia zapasowa to kopia katalogu `archive/`.

---

## 🌟 Zaawansowane Moduły Turniejowe

### 1. Szansa w tabeli
Kolumna „Szansa” pokazuje szansę na wybrany cut, a „Na koniec” przewidywane miejsce po swissie.

### 2. 🕵️ Inspektor Tiebreakerów (OMWP / GW% / OGW% Inspector)
Kliknięcie w pole tiebreakerów w dowolnej tabeli lub przycisk **„🔍 Inspektor Tiebreakerów”** otwiera pełne okno analityczne:
- **Karty podsumowania 3 tiebreakerów**:
  - `1. OMW %` (Opponent Match Win %) – procent wygranych meczów Twoich rywali.
  - `2. GW %` (Game Win %) – Twój bezpośredni procent wygranych pojedynczych gier (np. 2-0 vs 2-1).
  - `3. OGW %` (Opponent Game Win %) – średni procent wygranych pojedynczych gier wszystkich Twoich rywali.
- **Tabela historii rywali**: Lista wszystkich przeciwników ze wszystkich rund turnieju wraz ze szczegółami:
  - **Rywal MW%**: wskaźnik meczowy przeciwnika (z uwzględnieniem zasady Floor 33%).
  - **Rywal GW%**: wskaźnik wygranych partii przeciwnika (źródło Twojego wskaźnika OGW%).
  - **Wpływ na OMW%**:
    - 🚀 **Podbija tiebreaker**: Rywal ma wysoki bilans i ciągnie Twoje OMWP w górę.
    - 🛡️ **Podłoga 33%**: Rywal ma słaby bilans, ale chroni Cię oficjalny dolny limit turniejowy.
    - 📉 **Obniża tiebreaker**: Rywal wygrał mniej meczów niż wynosi Twoja średnia.
  - **Status stołów na żywo**: Wyświetla, czy Twój były rywal wciąż gra mecz w bieżącej rundzie (np. `⚔️ Stół #4 (W grze)`).
- **Prognoza Min/Max OMWP**: Pokazuje, jak zmieni się Twoje OMWP, jeśli wszyscy Twoi byli rywale wygrają swoje trwające mecze vs jeśli wszyscy przegrają.

### 3. 🔮 Symulator Parowań: „Z kim zagram w kolejnej rundzie?” (Next Round Pairings Predictor)
Symuluje działanie algorytmu Swiss pairing dla następnej rundy ($R+1$):
- **Zasada No-Rematches**: Bezwzględnie wyklucza wszystkich graczy, z którymi już grałeś w turnieju.
- **Scenariusze bieżącego meczu**:
  - `🟢 Jeśli WYGRASZ (+3 pkt)`
  - `🟡 Jeśli ZREMISUJESZ (+1 pkt)`
  - `🔴 Jeśli PRZEGRASZ (+0 pkt)`
- **Kalkulacja prawdopodobieństwa**:
  - Przypisuje wagi na podstawie bliskości koszyków punktowych ($\Delta$), trwających meczów na sali oraz podobieństwa OMWP.
  - Wskazuje typ parowania: `Ten sam koszyk punktowy`, `Bliski Pair-up`, `Pair-down`.
  - Wyświetla posortowaną listę najbardziej prawdopodobnych rywali wraz z ich aktualnym dorobkiem i bilansem.

---

## 🚀 Instalacja i Uruchomienie

### Wymagania:
- Serwer WWW z obsługą PHP (np. **XAMPP**, WampServer, Docker z Apache/PHP lub wbudowany serwer PHP CLI).
- Rozszerzenie PHP `curl` oraz `json` (włączone domyślnie w XAMPP).

### Krok po kroku:
1. Skopiuj katalog projektu do folderu głównego serwera:
   ```bash
   # Przykład dla XAMPP:
   C:\xampp\htdocs\lorcana-analitics
   ```
2. Uruchom moduł **Apache** w panelu XAMPP (lub uruchom wbudowany serwer PHP):
   ```bash
   php -S localhost:8000
   ```
3. Otwórz przeglądarkę pod adresem:
   ```
   http://localhost/lorcana-analitics/
   ```
4. Wpisz **Event ID** turnieju z platformy Ravensburger Play (np. z linku do turnieju) i wybierz wielkość Cutu (np. `4` dla Top 4 lub `8` dla Top 8).
5. Kliknij **"Odśwież / Śledź Live"** — aplikacja natychmiast pobierze strukturę turnieju, przeliczy tiebreakery i zaprezentuje optymalne strategie!

---

## 🧪 Testy Automatyczne i Case Study

Aplikacja posiada wbudowany pakiet testów jednostkowych i symulacji scenariuszowych oparty o wbudowany silnik `node:test`:

```bash
# Uruchomienie wszystkich testów (testy serwera wymagają PHP w PATH, XAMPP albo PHP_BIN; bez PHP są pomijane)
npm test

# Uruchomienie dedykowanego testu scenariusza R8 (Terry vs Crusty)
node --test tests/scenario-terry-crusty-r8.test.js
```

### 🔬 Case Study: Turniej 1007231 (Iconic Tour CCQ, 205 graczy, 8 rund Swiss, Cut do Top 32)
W rundzie 8 przy stole 14 spotkali się **Terry M** (15 pkt) oraz **[GPL] Crusty** (15 pkt).
- **Rzeczywisty wynik**: Terry wygrał 2:1, zdobywając 18 pkt (miejsce 17 – awans do Top 32), a Crusty z 15 pkt zajął 44. miejsce (odpadł).
- **Test symulacyjny remisu (`Intentional Draw` / TIE)**:
  - Obydwoje kończą z dorobkiem **16 pkt**.
  - OMWP Crusty'ego: **55.58%** $\longrightarrow$ **Miejsce #30** (✅ Awans do Top 32)
  - OMWP Terry'ego: **55.21%** $\longrightarrow$ **Miejsce #31** (✅ Awans do Top 32)
  - Próg awansu (Miejsce #32): Kryštof H (16 pkt, 53.65% OMWP)
  - Pierwszy pod kreską (Miejsce #33): Marek S (16 pkt, 51.56% OMWP)
  - **Wniosek**: Gdyby obaj gracze wzięli remis (ID), **obydwoje weszliby do Top 32**! Jest to podręcznikowy przykład *Obopólnego Złotego Remisu (Mutual Safe ID)*.

---

## 🚀 CI/CD & Auto-Deploy (OVHcloud Git Integration)

Projekt posiada automatyczne wdrażanie (Auto-Deploy) po każdym `git push` do gałęzi `main`:
- **OVH deploy URL**: ustaw `LORCANA_OVH_DEPLOY_URL` albo gitignored `ovh_deploy_url.txt` (nie commituj JWT).
- **GitHub webhook HMAC**: wymagany (`GITHUB_WEBHOOK_SECRET` / `webhook_secret.txt`) — bez sekretu handler zwraca 401.
- **Rotacja OVH**: po wycieku wygeneruj nowy webhook w panelu OVH i zaktualizuj env/plik lokalnie.
- **Bezpieczeństwo Produkcyjne**: Pliki runtime, bazy SQLite, cache oraz konfiguracja subskrypcji są ignorowane w `.gitignore` i chronione w `.htaccess`.

