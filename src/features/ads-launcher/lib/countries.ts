/**
 * The countries an audience can target, for the picker: every ISO 3166-1
 * country Meta sells ads in. Left out: the ones Meta cannot target (Cuba,
 * Iran, North Korea, Syria) and territories nobody lives in.
 *
 * Names come from the browser (Intl.DisplayNames), so there is no name table
 * to keep in step; the code is what the launch sends.
 */
const CODES =
  'AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ ' +
  'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
  'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
  'UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW';

/** Shown first: where most stores sell. */
export const COMMON_COUNTRIES = ['US', 'GB', 'CA', 'AU', 'NZ', 'DE', 'FR', 'IT', 'ES', 'NL'] as const;

export interface Country {
  code: string;
  name: string;
}

let names: Intl.DisplayNames | null | undefined;

/** "US" → "United States"; an unknown code is returned as it is. */
export function countryName(code: string): string {
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames(['en'], { type: 'region' });
    } catch {
      names = null;
    }
  }
  const upper = code.toUpperCase();
  try {
    return names?.of(upper) || upper;
  } catch {
    return upper;
  }
}

let all: Country[] | null = null;

/** Every targetable country, by name. */
export function allCountries(): Country[] {
  all ??= CODES.split(' ')
    .map(code => ({ code, name: countryName(code) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return all;
}

export const isKnownCountry = (code: string) => allCountries().some(c => c.code === code.toUpperCase());
