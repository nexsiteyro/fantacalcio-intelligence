export function parseCsv(text) {
  if (typeof text !== 'string') throw new TypeError('Il contenuto CSV deve essere testo.');

  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
        closedQuote = true;
      } else {
        field += character;
      }
      continue;
    }

    if (closedQuote && character !== ',' && character !== '\r' && character !== '\n') {
      throw new Error(`Carattere inatteso dopo un campo tra virgolette alla posizione ${index + 1}.`);
    }

    if (character === '"') {
      if (field.length !== 0 || closedQuote) {
        throw new Error(`Virgolette non valide alla posizione ${index + 1}.`);
      }
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
      closedQuote = false;
    } else if (character === '\r' || character === '\n') {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      row.push(field);
      if (row.some((value) => value.trim() !== '')) rows.push(row);
      row = [];
      field = '';
      closedQuote = false;
    } else {
      field += character;
    }
  }

  if (quoted) throw new Error('Campo CSV tra virgolette non terminato.');
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((value) => value.trim() !== '')) rows.push(row);
  }
  return rows;
}
