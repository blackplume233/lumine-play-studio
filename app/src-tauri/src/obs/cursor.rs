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

pub(super) fn render(frame: &Frame, physical: [i32; 2]) -> Option<(BgraFrame, [u32; 2])> {
    let source = &frame.raw.image;
    let size = [frame.meta.width, frame.meta.height];
    let cursor = project_cursor(physical, frame.meta.client_bbox, size)?;
    let mut image = BgraFrame::new(source.width, source.height, source.bytes.clone());
    draw_marker(&mut image, size, cursor);
    Some((image, cursor))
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
    }
}
