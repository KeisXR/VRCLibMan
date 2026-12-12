//! Which products to classify next, and settling them from BOOTH categories and details.
use super::*;

pub(crate) struct ExtractJob {
    pub booth_id: String,
    pub title: String,
    pub description: String,
    pub booth_category_id: Option<i64>,
    pub booth_category_name: String,
    pub booth_category_parent: String,
}

pub(crate) fn mark_description_seen(connection: &Connection, booth_id: &str) -> Result<(), String> {
    note_unavailable(connection, booth_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtractTarget {
    Unclassified,
    Stale,
    All,
}

pub(crate) fn parse_extract_target(value: &str) -> Result<ExtractTarget, String> {
    match value {
        "unclassified" => Ok(ExtractTarget::Unclassified),
        "stale" => Ok(ExtractTarget::Stale),
        "all" => Ok(ExtractTarget::All),
        _ => Err("分類対象が不正です".into()),
    }
}

pub(super) const EXTRACT_JOB_COLUMNS: &str = "booth_id, title, description_snippet, booth_category_id, booth_category_name, booth_category_parent";

/// 「未分類を分類」の対象。除外した商品と、カテゴリとジャンルの両方を手で固定した商品は入らない。
pub(super) const UNCLASSIFIED_WHERE: &str = "(extracted_at IS NULL OR category IS NULL)
                       AND NOT (category_locked = 1 AND genre_locked = 1)
                       AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)";

/// 「未分類を分類」で分類する商品が 1 件でもあるか。取り込みのあとの自動の分類（`auto_classify`）が見る。
pub(crate) fn has_unclassified_work(connection: &Connection) -> Result<bool, String> {
    connection
        .query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM products WHERE {UNCLASSIFIED_WHERE})"),
            [],
            |row| row.get(0),
        )
        .sql()
}

pub(super) fn map_extract_job(row: &rusqlite::Row<'_>) -> rusqlite::Result<ExtractJob> {
    Ok(ExtractJob {
        booth_id: row.get(0)?,
        title: row.get(1)?,
        description: row.get(2)?,
        booth_category_id: row.get(3)?,
        booth_category_name: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        booth_category_parent: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
    })
}

pub(crate) fn products_for_extract(
    connection: &Connection,
    target: ExtractTarget,
) -> Result<Vec<ExtractJob>, String> {
    let rows = match target {
        ExtractTarget::All => {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT {EXTRACT_JOB_COLUMNS} FROM products
                     WHERE booth_id NOT IN (SELECT booth_id FROM product_exclusions)
                       AND NOT (category_locked = 1 AND genre_locked = 1)
                     ORDER BY updated_at DESC"
                ))
                .sql()?;
            statement
                .query_map([], map_extract_job)
                .sql()?
                .collect::<Result<Vec<_>, _>>()
                .sql()?
        }
        ExtractTarget::Unclassified => {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT {EXTRACT_JOB_COLUMNS} FROM products
                     WHERE {UNCLASSIFIED_WHERE}
                     ORDER BY imported_at ASC"
                ))
                .sql()?;
            statement
                .query_map([], map_extract_job)
                .sql()?
                .collect::<Result<Vec<_>, _>>()
                .sql()?
        }
        ExtractTarget::Stale => {
            let mut statement = connection
                .prepare(&format!(
                    "SELECT {EXTRACT_JOB_COLUMNS} FROM products
                     WHERE extracted_at IS NOT NULL
                       AND category IS NOT NULL
                       AND classifier_version < ?1
                       AND description_snippet != ?2
                       AND NOT (category_locked = 1 AND genre_locked = 1)
                       AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)
                     ORDER BY updated_at DESC"
                ))
                .sql()?;
            statement
                .query_map(
                    params![
                        crate::classifier::CLASSIFIER_VERSION,
                        crate::model::UNAVAILABLE_DESCRIPTION
                    ],
                    map_extract_job,
                )
                .sql()?
                .collect::<Result<Vec<_>, _>>()
                .sql()?
        }
    };
    Ok(rows)
}

pub(super) struct BoothMeta {
    pub(super) id: Option<i64>,
    pub(super) name: String,
    pub(super) tags: Vec<String>,
}

pub(super) fn booth_tags_of(
    connection: &Connection,
    booth_id: &str,
) -> Result<Vec<String>, String> {
    Ok(booth_meta(connection, booth_id)?.tags)
}

pub(super) fn booth_meta(connection: &Connection, booth_id: &str) -> Result<BoothMeta, String> {
    connection
        .query_row(
            "SELECT booth_category_id, booth_category_name, booth_tags FROM products WHERE booth_id = ?1",
            params![booth_id],
            |row| {
                let tags: Option<String> = row.get(2)?;
                Ok(BoothMeta {
                    id: row.get(0)?,
                    name: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    tags: parse_list(tags.as_deref().unwrap_or("[]")),
                })
            },
        )
        .sql()
}

/// Category id or name, plus tags when the category is ambiguous, decides the row.
/// A locked category that disagrees is left to the title rules. Both locks are already excluded.
pub(crate) fn apply_booth_settlement(
    connection: &mut Connection,
    booth_id: &str,
) -> Result<bool, String> {
    if product_excluded(connection, booth_id)? {
        return Ok(false);
    }
    let existing = require_product(connection, booth_id)?;
    if classification_pinned(&existing) {
        return Ok(false);
    }
    if existing.description_snippet == crate::model::UNAVAILABLE_DESCRIPTION {
        return Ok(false);
    }
    let meta = booth_meta(connection, booth_id)?;
    let Some(mut settlement) = crate::booth_category::settle(meta.id, &meta.name, &meta.tags)
    else {
        return Ok(false);
    };
    // 201 / 215 are a coarse tool bucket. Placement and avatar-gimmick text
    // move the row. Specific categories (209/217) yield only to unambiguous non-clothing titles.
    if crate::booth_category::is_coarse_tool(meta.id, &meta.name)
        && let Some((category, genre)) = crate::classifier::coarse_tool_override(
            &existing.title,
            &existing.description_snippet,
            &meta.tags,
        )
    {
        settlement.category = category;
        settlement.genre = Some(genre);
    } else if let Some((category, genre)) = crate::classifier::specific_category_override(
        settlement.category,
        &existing.title,
        &existing.description_snippet,
        &meta.tags,
    ) {
        settlement.category = category;
        settlement.genre = Some(genre);
    }
    if existing.category_locked && existing.category != Some(settlement.category) {
        return Ok(false);
    }
    let threshold = settings(connection)?.confidence_threshold;
    apply_extraction_inner(
        connection,
        booth_id,
        &Extraction {
            category: settlement.category,
            genre: settlement.genre,
            compatible_avatars: Vec::new(),
            is_generic: false,
            confidence: 0.95,
        },
        threshold,
        false,
    )?;
    Ok(true)
}

pub(crate) fn products_needing_booth_detail(
    connection: &Connection,
) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare(
            "SELECT booth_id FROM products
             WHERE booth_detail_at IS NULL
               AND IFNULL(is_adult, 0) = 0
               AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)
             ORDER BY imported_at ASC",
        )
        .sql()?;
    let rows = statement
        .query_map([], |row| row.get(0))
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;
    Ok(rows)
}

/// `true` means stop the batch. RetryLater and a transport error leave the row unchecked.
/// A changed description clears the classification, so that reset goes in the log.
pub(crate) fn store_booth_detail(
    connection: &mut Connection,
    booth_id: &str,
    outcome: &crate::booth_detail::DetailOutcome,
) -> Result<bool, String> {
    let mut run = ClassificationRun::new(KIND_BOOTH_DETAIL, CLASSIFIER_NONE);
    observe(connection, &mut run, booth_id, |connection| {
        store_booth_detail_unlogged(connection, booth_id, outcome)
    })
}

pub(super) fn store_booth_detail_unlogged(
    connection: &mut Connection,
    booth_id: &str,
    outcome: &crate::booth_detail::DetailOutcome,
) -> Result<bool, String> {
    use crate::booth_detail::DetailOutcome;
    if product_by_id(connection, booth_id)?.is_none() {
        return Ok(false);
    }
    match outcome {
        DetailOutcome::RetryLater => Ok(true),
        DetailOutcome::Again => Ok(false),
        DetailOutcome::Adult => {
            // 年齢制限の印と、前に残した本文の消去を 1 つの書き込みにする（`merge_flag`）。
            let tx = connection.transaction().sql()?;
            let _ = merge_flag(&tx, booth_id, "is_adult", Some(true))?;
            let _ = stamp_booth_detail(&tx, booth_id)?;
            tx.commit().sql()?;
            Ok(false)
        }
        DetailOutcome::AgeGate => {
            let _ = stamp_booth_detail(connection, booth_id)?;
            Ok(false)
        }
        DetailOutcome::Missing => {
            let product = require_product(connection, booth_id)?;
            if product.description_snippet.trim().is_empty() {
                connection
                    .execute(
                        "UPDATE products SET description_snippet = ?1 WHERE booth_id = ?2",
                        params![crate::model::UNAVAILABLE_DESCRIPTION, booth_id],
                    )
                    .sql()?;
                note_unavailable(connection, booth_id)?;
            }
            let _ = stamp_booth_detail(connection, booth_id)?;
            Ok(false)
        }
        DetailOutcome::Public(item) => {
            // 年齢制限の商品は、拡張からの取り込み（`import_data`）と同じく説明・カテゴリ・タグを残さない。
            // 前に全年齢として残した分は、`merge_flag` が年齢制限の印と同じ書き込みの中で消す。
            let adult = item.is_adult == Some(true);
            let booth_category = if adult {
                None
            } else if item.category_id.is_some() || !item.category_name.is_empty() {
                Some(crate::model::BoothCategoryInput {
                    id: item.category_id,
                    name: item.category_name.clone(),
                    parent: item.category_parent.clone(),
                })
            } else {
                None
            };
            let incoming = IncomingProduct {
                booth_id: booth_id.to_string(),
                title: String::new(),
                shop: item.shop.clone(),
                description_snippet: if adult {
                    String::new()
                } else {
                    item.description.clone()
                },
                url: String::new(),
                thumbnail_url: None,
                variations: Vec::new(),
                downloads: Vec::new(),
                is_free: item.is_free,
                is_adult: item.is_adult,
                unpublished: None,
                received_gift: None,
                booth_category,
                booth_tags: (!adult).then(|| item.tags.clone()),
            };
            let tx = connection.transaction().sql()?;
            upsert(&tx, &incoming)?;
            tx.commit().sql()?;
            Ok(false)
        }
    }
}

pub(crate) fn classification_status(
    connection: &Connection,
) -> Result<crate::model::ClassificationStatus, String> {
    let stale_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM products
             WHERE extracted_at IS NOT NULL
               AND category IS NOT NULL
               AND classifier_version < ?1
               AND description_snippet != ?2
               AND NOT (category_locked = 1 AND genre_locked = 1)
               AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)",
            params![
                crate::classifier::CLASSIFIER_VERSION,
                crate::model::UNAVAILABLE_DESCRIPTION
            ],
            |row| row.get(0),
        )
        .sql()?;
    Ok(crate::model::ClassificationStatus {
        classifier_version: crate::classifier::CLASSIFIER_VERSION,
        stale_count: stale_count as u32,
    })
}

#[cfg(test)]
mod adult_detail_tests {
    use super::*;

    fn body(
        connection: &Connection,
        booth_id: &str,
    ) -> (String, Option<String>, Option<String>, i64) {
        connection
            .query_row(
                "SELECT description_snippet, booth_category_name, booth_tags, IFNULL(is_adult, 0)
                 FROM products WHERE booth_id = ?1",
                [booth_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap()
    }

    const ALL_AGES: &str = r#"{
        "products": [{
            "boothId": "7709101",
            "title": "サンプル衣装",
            "description": "全年齢のときの説明",
            "category": {"id": 209, "name": "3D衣装", "parent": {"name": "3Dモデル"}},
            "tags": ["VRChat"]
        }]
    }"#;

    #[test]
    fn detail_that_says_adult_clears_the_stored_body_text() {
        use crate::booth_detail::{DetailOutcome, PublicItem};
        let mut connection = open_memory().unwrap();
        import_export_json(&mut connection, ALL_AGES).unwrap();
        move_product_genre(&mut connection, "7709101", "asset", "gimmick").unwrap();
        assert!(!store_booth_detail(&mut connection, "7709101", &DetailOutcome::Adult).unwrap());
        assert_eq!(body(&connection, "7709101"), (String::new(), None, None, 1));
        let kept = require_product(&connection, "7709101").unwrap();
        assert!(kept.category_locked && kept.genre_locked);
        assert_eq!(kept.genre.as_deref(), Some("gimmick"));

        // 公開情報が年齢制限と言うときも、説明・カテゴリ・タグを残さない。
        let other = ALL_AGES.replace("7709101", "7709102");
        import_export_json(&mut connection, &other).unwrap();
        let item = PublicItem {
            description: "年齢制限の本文".into(),
            shop: "ショップ".into(),
            category_id: Some(209),
            category_name: "3D衣装".into(),
            category_parent: "3Dモデル".into(),
            tags: vec!["R-18".into()],
            is_free: None,
            is_adult: Some(true),
        };
        store_booth_detail(&mut connection, "7709102", &DetailOutcome::Public(item)).unwrap();
        assert_eq!(body(&connection, "7709102"), (String::new(), None, None, 1));
    }
}
