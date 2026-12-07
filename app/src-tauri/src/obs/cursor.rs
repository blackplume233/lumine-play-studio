// Cursor marker adapted from game_env.py in LumineResearch/Lumine2 (149cc3e, Apache-2.0).
// https://github.com/LumineResearch/Lumine2/tree/149cc3e

use lumine_play_studio_lib::native::obs_capture::BgraFrame;

use super::Frame;

const CROSS_HALF: i32 = 14;
const CROSS_LENGTH: usize = (CROSS_HALF * 2) as usize;
const RING_INNER_SQ: i32 = 11 * 11;
const RING_OUTER_SQ: i32 = 13 * 13;
const YELLOW: [u8; 4] = [0, 255, 255, 255];
const BLACK: [u8; 4] = [0, 0, 0, 255];
const GRID_MAJOR: [u8; 3] = [255, 240, 120];
const GRID_MINOR: [u8; 3] = [255, 232, 160];

pub(super) fn render(frame: &Frame, physical: [i32; 2]) -> Option<(BgraFrame, [u32; 2])> {
    let (image, cursor) = render_snapshot(frame, Some(physical), false)?;
    Some((image, cursor?))
}

pub(super) fn render_snapshot(frame: &Frame, physical: Option<[i32; 2]>, grid: bool) -> Option<(BgraFrame, Option<[u32; 2]>)> {
    let source = &frame.raw.image;
    let size = [frame.meta.width, frame.meta.height];
    let cursor = physical.and_then(|point| project_cursor(point, frame.meta.client_bbox, size));
    if !grid && cursor.is_none() {
        return None;
    }
    let mut image = BgraFrame::new(source.width, source.height, source.bytes.clone());
    if grid {
        draw_planning_grid(&mut image);
    }
    if let Some(point) = cursor {
        draw_marker(&mut image, size, point);
    }
    Some((image, cursor))
}

fn blend_pixel(image: &mut BgraFrame, x: i32, y: i32, color: [u8; 3], alpha: u32) {
    if x < 0 || y < 0 || x as u32 >= image.width || y as u32 >= image.height {
        return;
    }
    let offset = (y as usize * image.width as usize + x as usize) * 4;
    let inv = 256 - alpha;
    for channel in 0..3 {
        image.bytes[offset + channel] =
            ((u32::from(image.bytes[offset + channel]) * inv + u32::from(color[channel]) * alpha) >> 8) as u8;
    }
    image.bytes[offset + 3] = 255;
}

fn glyph_bits(ch: char) -> Option<[u8; 5]> {
    Some(match ch {
        '0' => [0b111, 0b101, 0b101, 0b101, 0b111],
        '1' => [0b010, 0b110, 0b010, 0b010, 0b111],
        '2' => [0b111, 0b001, 0b111, 0b100, 0b111],
        '3' => [0b111, 0b001, 0b111, 0b001, 0b111],
        '4' => [0b101, 0b101, 0b111, 0b001, 0b001],
        '5' => [0b111, 0b100, 0b111, 0b001, 0b111],
        '6' => [0b111, 0b100, 0b111, 0b101, 0b111],
        '7' => [0b111, 0b001, 0b001, 0b010, 0b010],
        '8' => [0b111, 0b101, 0b111, 0b101, 0b111],
        '9' => [0b111, 0b101, 0b111, 0b001, 0b111],
        '.' => [0b000, 0b000, 0b000, 0b000, 0b010],
        ',' => [0b000, 0b000, 0b000, 0b010, 0b100],
        _ => return None,
    })
}

fn draw_tag(image: &mut BgraFrame, x: i32, y: i32, text: &str, scale: i32, bg_alpha: u32, fg_alpha: u32) {
    let chars: Vec<[u8; 5]> = text.chars().filter_map(glyph_bits).collect();
    if chars.is_empty() {
        return;
    }
    let width = chars.len() as i32 * 4 * scale - scale + 2 * scale;
    let height = 5 * scale + 2 * scale;
    for dy in 0..height {
        for dx in 0..width {
            blend_pixel(image, x + dx, y + dy, [0, 0, 0], bg_alpha);
        }
    }
    for (idx, bits) in chars.iter().enumerate() {
        let gx = x + scale + idx as i32 * 4 * scale;
        let gy = y + scale;
        for (row, &mask) in bits.iter().enumerate() {
            for col in 0..3 {
                if (mask >> (2 - col)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            blend_pixel(image, gx + col * scale + sx, gy + row as i32 * scale + sy, GRID_MAJOR, fg_alpha);
                        }
                    }
                }
            }
        }
    }
}

pub(super) fn draw_planning_grid(image: &mut BgraFrame) {
    let w = image.width as i32;
    let h = image.height as i32;
    if w < 10 || h < 10 {
        return;
    }
    for step in 1..=9 {
        let x = (step * image.width as usize / 10) as i32;
        let y = (step * image.height as usize / 10) as i32;
        let major = step % 2 == 0;
        for row in 0..h {
            if major {
                blend_pixel(image, x - 1, row, [0, 0, 0], 56);
                blend_pixel(image, x, row, GRID_MAJOR, 120);
            } else if (row / 4) % 2 == 0 {
                blend_pixel(image, x, row, GRID_MINOR, 64);
            }
        }
        for col in 0..w {
            if major {
                blend_pixel(image, col, y - 1, [0, 0, 0], 56);
                blend_pixel(image, col, y, GRID_MAJOR, 120);
            } else if (col / 4) % 2 == 0 {
                blend_pixel(image, col, y, GRID_MINOR, 64);
            }
        }
    }
    if image.width < 200 || image.height < 120 {
        return;
    }
    let scale = if image.height >= 480 { 2 } else { 1 };
    for step in 1..=9 {
        let x = (step * image.width as usize / 10) as i32;
        let y = (step * image.height as usize / 10) as i32;
        let label = format!("0.{step}");
        draw_tag(image, x + 3, 4, &label, scale, 108, 224);
        draw_tag(image, 4, y + 3, &label, scale, 108, 224);
    }
    if image.width >= 640 && image.height >= 360 {
        for sy in [2, 4, 6, 8] {
            let y = (sy * image.height as usize / 10) as i32;
            for sx in [2, 4, 6, 8] {
                let x = (sx * image.width as usize / 10) as i32;
                let tag = format!(".{sx},.{sy}");
                draw_tag(image, x + 4, y + 4, &tag, 1, 96, 200);
            }
        }
    }
}

fn project_cursor([x, y]: [i32; 2], [left, top, right, bottom]: [i32; 4], [width, height]: [u32; 2]) -> Option<[u32; 2]> {
    if width == 0 || height == 0 || x < left || x >= right || y < top || y >= bottom {
        return None;
    }
    let scale = |point, start, end, size| {
        let offset = (i64::from(point) - i64::from(start)) as u64;
        let extent = (i64::from(end) - i64::from(start)) as u64;
        (offset * u64::from(size) / extent) as u32
    };
    Some([scale(x, left, right, width), scale(y, top, bottom, height)])
}

fn draw_marker(image: &mut BgraFrame, [width, height]: [u32; 2], [x, y]: [u32; 2]) {
    // The capture fallbacks can still need a JPEG resize. Map each marker pixel
    // back onto a source pixel span so its size is expressed in output pixels.
    let edges = |center: u32, output: u32, source: u32| -> [usize; CROSS_LENGTH + 1] {
        std::array::from_fn(|index| {
            let edge = i64::from(center) + index as i64 - i64::from(CROSS_HALF);
            let edge = edge.clamp(0, i64::from(output)) as u64;
            (edge * u64::from(source)).div_ceil(u64::from(output)) as usize
        })
    };
    let columns = edges(x, width, image.width);
    let rows = edges(y, height, image.height);
    let stride = image.width as usize * 4;
    for (row, vertical) in rows.windows(2).enumerate() {
        let dy = row as i32 - CROSS_HALF;
        for (column, horizontal) in columns.windows(2).enumerate() {
            let dx = column as i32 - CROSS_HALF;
            let distance_sq = dx * dx + dy * dy;
            let color = if (-1..=0).contains(&dx) || (-1..=0).contains(&dy) {
                YELLOW
            } else if (RING_INNER_SQ..RING_OUTER_SQ).contains(&distance_sq) {
                BLACK
            } else {
                continue;
            };
            for source_row in vertical[0]..vertical[1] {
                let offset = source_row * stride;
                for pixel in image.bytes[offset + horizontal[0] * 4..offset + horizontal[1] * 4].chunks_exact_mut(4) {
                    pixel.copy_from_slice(&color);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{FrameMetadata, RawFrame, State};
    use std::sync::Arc;
    use std::time::Instant;

    const BACKGROUND: [u8; 4] = [19, 42, 77, 255];

    fn pixel(image: &BgraFrame, x: usize, y: usize) -> &[u8] {
        let offset = (y * image.width as usize + x) * 4;
        &image.bytes[offset..offset + 4]
    }

    #[test]
    fn projects_offset_physical_desktop_coordinates_into_scaled_frame() {
        let bounds = [-3840, 200, -1920, 1280];
        let size = [1280, 720];
        assert_eq!(project_cursor([-2880, 740], bounds, size), Some([640, 360]));
        assert_eq!(project_cursor([-3840, 200], bounds, size), Some([0, 0]));
        assert_eq!(project_cursor([-1921, 1279], bounds, size), Some([1279, 719]));
        for point in [[-3841, 740], [-1920, 740], [-2880, 199], [-2880, 1280]] {
            assert_eq!(project_cursor(point, bounds, size), None);
        }
        assert_eq!(project_cursor([0, 0], [0, 0, 0, 10], size), None);
    }

    #[test]
    fn draws_two_pixel_cross_and_ring_and_clips_at_frame_edges() {
        let mut image = BgraFrame::new(40, 40, BACKGROUND.repeat(40 * 40));
        draw_marker(&mut image, [40, 40], [20, 20]);
        assert_eq!(pixel(&image, 6, 20), YELLOW);
        assert_eq!(pixel(&image, 33, 19), YELLOW);
        assert_eq!(pixel(&image, 34, 20), BACKGROUND);
        assert_eq!(pixel(&image, 6, 21), BACKGROUND);
        assert_eq!(pixel(&image, 20, 6), YELLOW);
        assert_eq!(pixel(&image, 28, 28), BLACK);
        assert_eq!(pixel(&image, 27, 27), BACKGROUND);
        assert_eq!(pixel(&image, 30, 30), BACKGROUND);

        draw_marker(&mut image, [40, 40], [0, 0]);
        assert_eq!(pixel(&image, 0, 0), YELLOW);
        assert_eq!(pixel(&image, 13, 0), YELLOW);
        assert_eq!(pixel(&image, 14, 0), BACKGROUND);
        assert_eq!(pixel(&image, 8, 8), BLACK);
        draw_marker(&mut image, [40, 40], [39, 39]);
        assert_eq!(pixel(&image, 39, 39), YELLOW);
        assert_eq!(pixel(&image, 0, 39), BACKGROUND);
    }

    #[test]
    fn renders_into_transient_pixels_using_the_selected_evidence_geometry() {
        let observed = Instant::now();
        let client_bbox = [-300, 100, -220, 180];
        let mut state = State::new("fixture".into(), 30);
        state.publish_raw(RawFrame {
            image: BgraFrame::new(80, 80, BACKGROUND.repeat(80 * 80)),
            client_bbox,
            backend: "bitblt",
            captured: observed,
            epoch: 0,
        }, 1, observed);
        let raw = Arc::clone(state.raw.as_ref().unwrap());
        state.latest_evidence = Some(Arc::new(Frame {
            meta: FrameMetadata {
                frame_id: 1, elapsed: 0.0, width: 40, height: 40, client_bbox,
                captured_at: 100.0, bytes: 3, file: Some("frames/00000001.jpg".into()),
            },
            jpeg: Arc::new(vec![1, 2, 3]),
            raw: Arc::clone(&raw),
            observed,
        }));
        state.publish_raw(RawFrame {
            image: BgraFrame::new(80, 80, BLACK.repeat(80 * 80)),
            client_bbox,
            backend: "bitblt",
            captured: observed,
            epoch: 0,
        }, 2, observed);
        let archived = state.evidence().unwrap();
        let (overlay, cursor) = render(archived, [-260, 140]).unwrap();
        assert_eq!(cursor, [20, 20]);
        assert_eq!(pixel(&overlay, 40, 40), YELLOW);
        assert_eq!(pixel(&overlay, 12, 40), YELLOW);
        assert_eq!(pixel(&overlay, 11, 40), BACKGROUND);
        assert_eq!(pixel(&raw.image, 40, 40), BACKGROUND);
        assert_eq!(archived.jpeg.as_slice(), &[1, 2, 3]);
        assert!(render(archived, [-220, 140]).is_none());

        let (both, both_cursor) = render_snapshot(archived, Some([-260, 140]), true).unwrap();
        assert_eq!(both_cursor, Some([20, 20]));
        assert_eq!(pixel(&both, 40, 40), YELLOW);
        assert_ne!(pixel(&both, 16, 0), BACKGROUND);
        assert_eq!(pixel(&raw.image, 16, 0), BACKGROUND);

        let (grid_only, none_cursor) = render_snapshot(archived, Some([-220, 140]), true).unwrap();
        assert_eq!(none_cursor, None);
        assert_ne!(pixel(&grid_only, 16, 0), BACKGROUND);
    }
}
