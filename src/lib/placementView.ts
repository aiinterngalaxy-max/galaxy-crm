/**
 * The layout as the device placement sees it — shared by the placement plan (WiringPlanPanel) and the Floor Plan
 * print view, so both draw exactly the same badges.
 */
import { buildWiringPlan, layoutFactsFromLabels, type LayoutFacts, type WiringInputs } from './wiringPlan'
import { withAutoRooms } from './wiringRooms'
import { chooseWalls } from './wiringGeometry'
import { labelsOnDrawing, OCR_VERSION } from './layoutOcr'
import { computeMarkers, applyOverrides, renderMarkedLayout, wallsFromImage } from './wiringMarkup'
import { placeLights } from './lightPlacement'

/** identifies one layout image (for the room names read off it, which are saved with the quotation) */
export const imageKeyOf = (image: string | null | undefined) => (image ? `${image.length}:${image.slice(-64)}` : '')

/**
 * The layout's facts: what the upload read (labels, TV marks, walls), walls read from the picture when it had none,
 * and room names read off the picture (OCR) when it had no text names.
 */
export function combineFacts(
  layoutFacts: LayoutFacts | null, layoutImage: string | null,
  pixelWalls: { walls: number[][]; frame: { w: number; h: number } } | null,
  layoutLabels: WiringInputs['layoutLabels'],
): LayoutFacts | null {
  if (!layoutFacts && !layoutImage) return null
  const f0: LayoutFacts = layoutFacts || { rooms: [], tvPoints: [], mainEntry: null }
  // the PDF's own wall shapes or the picture's walls: whichever closes more rooms (see chooseWalls)
  const f = pixelWalls ? { ...f0, walls: chooseWalls(f0.walls, pixelWalls.walls, pixelWalls.frame.w, pixelWalls.frame.h), frame: pixelWalls.frame } : f0
  const read = layoutLabels?.image === imageKeyOf(layoutImage) && layoutLabels.v === OCR_VERSION ? labelsOnDrawing(layoutLabels.labels, f.walls) : []
  if (f.rooms.length || !read.length || !f.frame) return f
  return { ...layoutFactsFromLabels(read, Math.max(f.frame.w, f.frame.h), f.walls, f.frame), walls: f.walls, frame: f.frame }
}

/** The layout image with every placed device drawn on it (drags included), or null without a quotation / layout. */
export async function markedLayoutImage(layoutImage: string, layoutFacts: LayoutFacts | null, wiring: WiringInputs) {
  const pixelWalls = await wallsFromImage(layoutImage).catch(() => null)
  const base = combineFacts(layoutFacts, layoutImage, pixelWalls && pixelWalls.walls.length ? pixelWalls : null, wiring.layoutLabels)
  if (!base) return null
  const facts = withAutoRooms(base, wiring.matrix)
  const plan = buildWiringPlan(wiring, facts)
  return renderMarkedLayout(layoutImage, (w, h) => {
    const auto = computeMarkers(plan, facts, wiring.matrix, w, h)
    const lights = placeLights({ matrix: wiring.matrix, facts, plan, markers: auto, imgW: w, imgH: h })
    return applyOverrides([...auto, ...lights.markers], wiring.pos, w, h)
  })
}
