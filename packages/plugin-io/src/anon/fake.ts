/** Small built-in word lists for the fake rules. Common, neutral, and nobody's data. */

export const FIRST_NAMES = [
  'Alex', 'Amara', 'Anders', 'Aiko', 'Beatrice', 'Bruno', 'Camila', 'Chen', 'Dario', 'Delia',
  'Elena', 'Emil', 'Farah', 'Felix', 'Greta', 'Gustavo', 'Hana', 'Hugo', 'Ingrid', 'Ivan',
  'Jade', 'Jonas', 'Kaito', 'Katya', 'Lena', 'Leo', 'Maya', 'Marco', 'Nadia', 'Nils',
  'Olga', 'Oscar', 'Paula', 'Pavel', 'Quinn', 'Rafael', 'Rosa', 'Sanjay', 'Sofia', 'Stefan',
  'Tara', 'Tomas', 'Uma', 'Viktor', 'Wanda', 'Xavier', 'Yara', 'Yusuf', 'Zoe', 'Zane',
] as const;

export const LAST_NAMES = [
  'Abbott', 'Alvarez', 'Andersen', 'Bauer', 'Becker', 'Bianchi', 'Castillo', 'Chandra', 'Dubois', 'Duarte',
  'Eriksen', 'Fischer', 'Fontaine', 'Garcia', 'Gruber', 'Haas', 'Horvat', 'Ivanova', 'Jansen', 'Keller',
  'Kowalski', 'Larsen', 'Lindgren', 'Maier', 'Moreau', 'Nakamura', 'Novak', 'Okafor', 'Olsen', 'Petrov',
  'Quintero', 'Rossi', 'Santos', 'Schmidt', 'Silva', 'Tanaka', 'Thorsen', 'Varga', 'Vogel', 'Weber',
  'Wolff', 'Yilmaz', 'Zimmer', 'Zielinski',
] as const;

export const CITIES = [
  'Ashford', 'Brookfield', 'Cedar Falls', 'Dunmore', 'Eastvale', 'Fairhaven', 'Glenwood', 'Harborview', 'Ironwood', 'Junction City',
  'Kingsley', 'Lakeside', 'Maplewood', 'Northgate', 'Oakridge', 'Pinehurst', 'Queensbury', 'Riverton', 'Stonebridge', 'Thornton',
  'Upland', 'Valleyview', 'Westfield', 'Yarmouth', 'Zephyr Hills',
] as const;

export const STREETS = [
  'Maple', 'Oak', 'Cedar', 'Elm', 'Pine', 'Birch', 'Willow', 'Hillcrest', 'Lakeview', 'Sunset',
  'Meadow', 'Orchard', 'Highland', 'Park', 'Mill', 'Church', 'Station', 'Garden', 'Spring', 'Ridge',
] as const;

export const STREET_KINDS = ['Street', 'Avenue', 'Road', 'Lane', 'Way', 'Court'] as const;

/** The domain of fake emails: reserved by RFC 2606, it never reaches a real mailbox. */
export const FAKE_DOMAIN = 'example.invalid';
