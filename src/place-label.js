export function placeLabel(place) {
  return [place.name, place.region, place.district].filter(Boolean).join(" · ");
}
