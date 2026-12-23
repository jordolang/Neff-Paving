import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/models.dart';
import '../../core/json.dart';
import '../../core/session.dart';
import '../../services/launchers.dart';
import '../../ui/widgets.dart';
import '../jobs/job_widgets.dart';

/// Projects other customers chose to share.
class GalleryScreen extends ConsumerWidget {
  const GalleryScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final api = ref.read(apiProvider);
    return AsyncList<GalleryItem>(
      load: () => api.listOf('/gallery', GalleryItem.fromJson),
      empty: 'No shared projects yet.',
      emptyIcon: Icons.photo_library_outlined,
      itemBuilder: (context, g, _) => Card(
        clipBehavior: Clip.antiAlias,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (g.media.isNotEmpty)
            GestureDetector(
              onTap: () => pushPage(context, MediaViewer(media: g.media)),
              child: NetImage(g.media.first.previewUrl, height: 200, width: double.infinity),
            ),
          ListTile(
            title: Text(g.jobTitle),
            subtitle: Text([g.customerName, g.city].where((s) => s.isNotEmpty).join(' · ')),
            trailing: g.review == null ? null : StarRating(g.review!.rating, size: 16),
          ),
          if (g.media.length > 1) Padding(padding: const EdgeInsets.fromLTRB(12, 0, 12, 12), child: MediaStrip(media: g.media)),
          if (g.review?.comment.isNotEmpty ?? false)
            Padding(padding: const EdgeInsets.fromLTRB(16, 0, 16, 16), child: Text('“${g.review!.comment}”')),
        ]),
      ),
    );
  }
}

class ReviewsScreen extends ConsumerWidget {
  const ReviewsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final api = ref.read(apiProvider);
    // Reviews and the Google rating card load together, so pull-to-refresh updates both.
    Future<(List<Review>, GoogleListing?)> load() async {
      final summary = api.get('/reviews/summary').then<Object?>((v) => v).catchError((Object _) => null);
      final reviews = await api.listOf('/reviews', Review.fromJson);
      return (reviews, GoogleListing.maybe(asMap(await summary)['google']));
    }

    return AsyncView<(List<Review>, GoogleListing?)>(
      load: load,
      builder: (context, data, _) {
        final (reviews, google) = data;
        return ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.only(bottom: 96, top: 4),
          children: [
            if (google != null) GoogleListingCard(listing: google),
            if (reviews.isEmpty && google == null) const EmptyState(message: 'No reviews yet.', icon: Icons.star_outline),
            for (final r in reviews) ReviewTile(review: r),
          ],
        );
      },
    );
  }
}

/// Overall Google rating with links to read every review and to write one.
class GoogleListingCard extends StatelessWidget {
  const GoogleListingCard({super.key, required this.listing});

  final GoogleListing listing;

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    return Card(
      margin: const EdgeInsets.fromLTRB(12, 8, 12, 8),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Text(listing.rating?.toStringAsFixed(1) ?? '–', style: text.headlineMedium),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                StarRating((listing.rating ?? 0).round(), size: 18),
                Text('${listing.reviewCount} reviews on Google', style: text.bodySmall),
              ]),
            ),
          ]),
          const SizedBox(height: 8),
          Wrap(spacing: 8, children: [
            if (listing.mapsUrl != null)
              OutlinedButton(onPressed: () => Launchers.openUrl(listing.mapsUrl!), child: const Text('See all on Google')),
            if (listing.writeReviewUrl != null)
              FilledButton(onPressed: () => Launchers.openUrl(listing.writeReviewUrl!), child: const Text('Write a review')),
          ]),
        ]),
      ),
    );
  }
}

class ReviewTile extends StatelessWidget {
  const ReviewTile({super.key, required this.review, this.trailing, this.onTap});

  final Review review;
  final Widget? trailing;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Card(
        child: ListTile(
          onTap: onTap ?? (review.reviewUrl == null ? null : () => Launchers.openUrl(review.reviewUrl!)),
          title: Row(children: [
            StarRating(review.rating, size: 18),
            const SizedBox(width: 8),
            Expanded(child: Text(review.displayName, overflow: TextOverflow.ellipsis)),
            if (review.isGoogle) Text('Google', style: Theme.of(context).textTheme.labelSmall),
          ]),
          subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            if (review.comment.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 6), child: Text(review.comment)),
            if (review.response != null && review.response!.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Text('Response: ${review.response}', style: const TextStyle(fontStyle: FontStyle.italic)),
              ),
            Text(review.relativeTime ?? fmtDate(review.createdAt), style: Theme.of(context).textTheme.bodySmall),
          ]),
          trailing: trailing,
        ),
      );
}
