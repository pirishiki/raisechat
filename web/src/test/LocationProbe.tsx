import { useLocation } from 'react-router'

// いまの場所（URL）を画面の外に出して、テストから見えるようにする。
export function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{location.pathname + location.search}</div>
}
