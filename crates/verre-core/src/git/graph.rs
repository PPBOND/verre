//! Lane layout for the commit graph.
//!
//! Rows arrive children first. Each lane waits for one commit; a parent waited for by a lane is
//! joined instead of getting a second lane, so lines never run in parallel for the same commit.
//! The layout keeps a copy of the lanes every `CHECKPOINT` rows, so drawing any visible window
//! replays at most `CHECKPOINT` rows instead of the whole history.

use gix::ObjectId;
use verre_proto::rpc::{GitGraphLine, GitGraphPart, GitGraphRow};

const CHECKPOINT: usize = 256;

#[derive(Clone, Default)]
struct Lanes {
    waiting: Vec<Option<(ObjectId, u16)>>,
    next_color: u16,
}

impl Lanes {
    fn new_color(&mut self) -> u16 {
        let color = self.next_color;
        self.next_color = self.next_color.wrapping_add(1);
        color
    }

    fn free_lane(&mut self) -> usize {
        match self.waiting.iter().position(Option::is_none) {
            Some(lane) => lane,
            None => {
                self.waiting.push(None);
                self.waiting.len() - 1
            }
        }
    }

    fn lane_of(&self, id: &ObjectId) -> Option<usize> {
        self.waiting
            .iter()
            .position(|lane| lane.is_some_and(|(waiting, _)| waiting == *id))
    }

    /// Places one commit and returns its row; `draw` skips building the lines.
    fn place(&mut self, id: &ObjectId, parents: &[ObjectId], draw: bool) -> Option<GitGraphRow> {
        let before = draw.then(|| self.waiting.clone());
        let (lane, color) = match self.lane_of(id) {
            Some(lane) => (lane, self.waiting[lane].expect("waiting lane").1),
            None => {
                let lane = self.free_lane();
                (lane, self.new_color())
            }
        };
        self.waiting[lane] = None;
        let mut bottom = Vec::with_capacity(parents.len());
        for (index, parent) in parents.iter().enumerate() {
            let target = match self.lane_of(parent) {
                Some(existing) => existing,
                None => {
                    let target = if index == 0 { lane } else { self.free_lane() };
                    let color = if index == 0 { color } else { self.new_color() };
                    self.waiting[target] = Some((*parent, color));
                    target
                }
            };
            bottom.push(target);
        }
        let width = self.waiting.len().max(lane + 1);
        while self.waiting.last().is_some_and(Option::is_none) {
            self.waiting.pop();
        }
        let before = before?;
        let mut lines = Vec::with_capacity(before.len() + bottom.len());
        for (index, waiting) in before.iter().enumerate() {
            let Some((waiting, line_color)) = waiting else {
                continue;
            };
            let part = if waiting == id {
                GitGraphPart::Top
            } else {
                GitGraphPart::Through
            };
            lines.push(GitGraphLine {
                part,
                from: index as u16,
                to: if part == GitGraphPart::Top {
                    lane as u16
                } else {
                    index as u16
                },
                color: *line_color,
            });
        }
        for target in bottom {
            let line_color = self
                .waiting
                .get(target)
                .copied()
                .flatten()
                .map_or(color, |(_, color)| color);
            lines.push(GitGraphLine {
                part: GitGraphPart::Bottom,
                from: lane as u16,
                to: target as u16,
                color: line_color,
            });
        }
        Some(GitGraphRow {
            lane: lane as u16,
            color,
            width: width.max(before.len()) as u16,
            lines,
        })
    }
}

#[derive(Default)]
pub(super) struct Layout {
    lanes: Lanes,
    checkpoints: Vec<Lanes>,
    placed: usize,
}

impl Layout {
    /// Records the next row; rows must be added in order.
    pub(super) fn push(&mut self, id: &ObjectId, parents: &[ObjectId]) {
        if self.placed.is_multiple_of(CHECKPOINT) {
            self.checkpoints.push(self.lanes.clone());
        }
        self.lanes.place(id, parents, false);
        self.placed += 1;
    }

    /// Draws rows `start..end` of those already pushed. `row(i)` returns row `i`'s commit and parents.
    pub(super) fn rows<'a>(
        &self,
        start: usize,
        end: usize,
        row: impl Fn(usize) -> (&'a ObjectId, &'a [ObjectId]),
    ) -> Vec<GitGraphRow> {
        let end = end.min(self.placed);
        if start >= end {
            return Vec::new();
        }
        let checkpoint = start / CHECKPOINT;
        let mut lanes = self.checkpoints[checkpoint].clone();
        let mut out = Vec::with_capacity(end - start);
        for index in checkpoint * CHECKPOINT..end {
            let (id, parents) = row(index);
            if let Some(drawn) = lanes.place(id, parents, index >= start) {
                out.push(drawn);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> ObjectId {
        ObjectId::from_bytes_or_panic(&[n; 20])
    }

    fn layout(rows: &[(u8, &[u8])]) -> Vec<GitGraphRow> {
        let rows: Vec<(ObjectId, Vec<ObjectId>)> = rows
            .iter()
            .map(|(commit, parents)| (id(*commit), parents.iter().map(|p| id(*p)).collect()))
            .collect();
        let mut layout = Layout::default();
        for (commit, parents) in &rows {
            layout.push(commit, parents);
        }
        layout.rows(0, rows.len(), |index| {
            (&rows[index].0, rows[index].1.as_slice())
        })
    }

    fn line(part: GitGraphPart, from: u16, to: u16) -> (GitGraphPart, u16, u16) {
        (part, from, to)
    }

    fn shape(row: &GitGraphRow) -> Vec<(GitGraphPart, u16, u16)> {
        row.lines
            .iter()
            .map(|line| (line.part, line.from, line.to))
            .collect()
    }

    #[test]
    fn merge_branches_out_and_joins_back() {
        use GitGraphPart::{Bottom, Through, Top};
        // 4 merges 3 (first parent) and 2; both come from 1.
        let rows = layout(&[(4, &[3, 2]), (3, &[1]), (2, &[1]), (1, &[])]);
        assert_eq!((rows[0].lane, rows[0].width), (0, 2));
        assert_eq!(shape(&rows[0]), [line(Bottom, 0, 0), line(Bottom, 0, 1)]);
        assert_eq!(rows[1].lane, 0);
        assert_eq!(
            shape(&rows[1]),
            [line(Top, 0, 0), line(Through, 1, 1), line(Bottom, 0, 0)]
        );
        // 2 sits on lane 1 and joins lane 0, which already waits for 1.
        assert_eq!(rows[2].lane, 1);
        assert_eq!(
            shape(&rows[2]),
            [line(Through, 0, 0), line(Top, 1, 1), line(Bottom, 1, 0)]
        );
        assert_eq!((rows[3].lane, rows[3].width), (0, 1));
        assert_eq!(shape(&rows[3]), [line(Top, 0, 0)]);
        assert_eq!(rows[0].color, rows[1].color);
        assert_ne!(rows[0].color, rows[2].color);
    }

    #[test]
    fn unrelated_tips_reuse_free_lanes() {
        // Two roots: 2 ends its lane, so 1 (a new tip) takes lane 0 again.
        let rows = layout(&[(3, &[2]), (2, &[]), (1, &[])]);
        assert_eq!(
            rows.iter().map(|row| row.lane).collect::<Vec<_>>(),
            [0, 0, 0]
        );
        assert!(rows[2].lines.is_empty());
    }

    #[test]
    fn any_window_matches_a_full_replay() {
        // A long chain with a side branch every 7 commits crosses several checkpoints.
        let count = CHECKPOINT * 3 + 17;
        let ids: Vec<ObjectId> = (0..count)
            .map(|n| {
                let mut bytes = [0u8; 20];
                bytes[..8].copy_from_slice(&(n as u64).to_be_bytes());
                ObjectId::from_bytes_or_panic(&bytes)
            })
            .collect();
        let mut rows = Vec::new();
        for n in 0..count {
            let mut parents = Vec::new();
            if n + 1 < count {
                parents.push(ids[n + 1]);
            }
            if n % 7 == 0 && n + 3 < count {
                parents.push(ids[n + 3]);
            }
            rows.push((ids[n], parents));
        }
        let mut layout = Layout::default();
        for (commit, parents) in &rows {
            layout.push(commit, parents);
        }
        let row = |index: usize| (&rows[index].0, rows[index].1.as_slice());
        let full = layout.rows(0, count, row);
        for start in [
            0,
            1,
            CHECKPOINT - 1,
            CHECKPOINT,
            CHECKPOINT * 2 + 5,
            count - 3,
        ] {
            assert_eq!(
                layout.rows(start, start + 40, row),
                full[start..(start + 40).min(count)]
            );
        }
    }
}
