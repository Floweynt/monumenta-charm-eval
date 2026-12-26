#include "common/eval_fast.h"
#include "common/aligned_eval.h"
#include "common/charm.h"
#include "common/eval.h"
#include "common/gen/charm_data.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <span>
#include <thread>
#include <utility>
#include <vector>

namespace mtce
{
    namespace
    {
        using namespace vec;
        constexpr int64_t STAT_CAP = ENCODED_CHARM_STAT_SCALE;

        struct active_charm
        {
            charm_id original_index{};
            uint32_t charm_power{};
            bool has_upgrade{};
            std::vector<int32_t> stats;
        };

        struct fast_option
        {
            charm_id original_index{};
            std::vector<std::pair<uint16_t, int32_t>> entries;
            int64_t heuristic_value{};
        };

        struct fast_group
        {
            uint32_t charm_power{};
            std::vector<int32_t> options;
        };

        // Mirrors the preprocessing in eval_naive.cpp so both algorithms score
        // the exact same encoded stat tables.
        struct prep_result
        {
            std::vector<size_t> important_abilities;
            std::vector<active_charm> charms;
            std::vector<int32_t> weights;
        };

        auto prepare_data(const std::vector<charm>& charms, const charm_weights& weights) -> prep_result
        {
            std::vector<size_t> important_abilities;

            for (std::size_t ability_id = 0; ability_id < ABILITY_COUNT; ability_id++)
            {
                if (weights.at(ability_id) == 0)
                {
                    continue;
                }

                bool has_nonzero = false;
                for (const auto& charm : charms)
                {
                    if (charm.charm_data.at(ability_id) != 0)
                    {
                        has_nonzero = true;
                        break;
                    }
                }

                if (!has_nonzero)
                {
                    continue;
                }

                important_abilities.push_back(ability_id);
            }

            std::vector<active_charm> compact_charms;
            compact_charms.reserve(charms.size());

            for (size_t i = 0; i < charms.size(); i++)
            {
                const auto& charm = charms[i];
                active_charm compact;
                compact.original_index = (charm_id)i;
                compact.charm_power = charm.charm_power;
                compact.has_upgrade = charm.has_upgrade;
                compact.stats.reserve(important_abilities.size());

                bool has_nonzero = false;

                for (const auto ability_id : important_abilities)
                {
                    const auto rel_value = charm.charm_data.at(ability_id) / EFFECT_CAPS.at(ability_id);
                    has_nonzero |= (charm.charm_data.at(ability_id) != 0);
                    compact.stats.push_back((int32_t)(rel_value * ENCODED_CHARM_STAT_SCALE));
                }

                if (has_nonzero)
                {
                    compact_charms.emplace_back(std::move(compact));
                }
            }

            std::vector<int32_t> compact_weights;
            compact_weights.reserve(important_abilities.size());
            for (const auto ability_id : important_abilities)
            {
                compact_weights.push_back(weights.at(ability_id));
            }

            return {
                .important_abilities = std::move(important_abilities),
                .charms = std::move(compact_charms),
                .weights = std::move(compact_weights),
            };
        }

        auto option_solo_utility(const fast_option& option, std::span<const int32_t> weights) -> int64_t
        {
            int64_t result = 0;
            for (const auto& [ability, value] : option.entries)
            {
                const int64_t capped = std::min<int64_t>((int64_t)value, STAT_CAP);
                result += capped * (int64_t)weights[ability];
            }
            return result;
        }

        auto better_option_order(const fast_option& a, const fast_option& b) -> bool
        {
            if (a.heuristic_value != b.heuristic_value)
            {
                return a.heuristic_value > b.heuristic_value;
            }
            return a.original_index < b.original_index;
        }

        struct solver_result
        {
            int64_t utility = 0;
            std::vector<charm_id> charms;
            std::array<int32_t, CHARM_COUNT_MAX> option_ids{};
        };

        struct fast_solver
        {
            std::span<const int32_t> weights;
            std::span<const fast_option> options;
            std::span<const fast_group> groups;
            uint32_t max_cp;
            size_t n_abilities;

            int64_t best_utility = 0;
            std::array<int32_t, CHARM_COUNT_MAX> best_options{};
            std::vector<int64_t> stats;
            std::array<int32_t, CHARM_COUNT_MAX> current_options{};

            uint64_t visited_nodes = 0;
            uint64_t pruned_nodes = 0;

            void reset_stats() { std::fill(stats.begin(), stats.end(), 0); }

            void apply_option(const fast_option& option, int64_t& utility)
            {
                for (const auto& [ability, value] : option.entries)
                {
                    const int64_t old_stat = stats[ability];
                    const int64_t old_capped = std::min(old_stat, STAT_CAP);
                    const int64_t new_stat = old_stat + value;
                    const int64_t new_capped = std::min(new_stat, STAT_CAP);
                    stats[ability] = new_stat;
                    utility += (new_capped - old_capped) * (int64_t)weights[ability];
                }
            }

            void undo_option(const fast_option& option)
            {
                for (const auto& [ability, value] : option.entries)
                {
                    stats[ability] -= value;
                }
            }

            int64_t exact_marginal(const fast_option& option) const
            {
                int64_t delta = 0;
                for (const auto& [ability, value] : option.entries)
                {
                    const int64_t old_stat = stats[ability];
                    const int64_t old_capped = std::min(old_stat, STAT_CAP);
                    const int64_t new_capped = std::min(old_stat + value, STAT_CAP);
                    delta += (new_capped - old_capped) * (int64_t)weights[ability];
                }
                return delta;
            }

            // Upper bound on the gain of adding this option to the current state.
            // Negative contributions are discarded (they can only lower utility
            // when all weights are positive), and the remaining positive gains
            // are evaluated through the capped utility, which is concave.
            int64_t positive_marginal(const fast_option& option) const
            {
                int64_t delta = 0;
                for (const auto& [ability, value] : option.entries)
                {
                    if (value <= 0)
                    {
                        continue;
                    }
                    const int64_t old_stat = stats[ability];
                    if (old_stat >= STAT_CAP)
                    {
                        continue;
                    }
                    const int64_t new_capped = std::min(old_stat + value, STAT_CAP);
                    const int64_t old_capped = std::min(old_stat, STAT_CAP);
                    delta += (new_capped - old_capped) * (int64_t)weights[ability];
                }
                return delta;
            }

            // Returns true when no feasible continuation of the current branch
            // can improve best_utility.
            auto can_prune(size_t start_group, int chosen, uint32_t used_cp, int64_t current_utility) -> bool
            {
                const int remaining_slots = (int)CHARM_COUNT_MAX - chosen;
                if (remaining_slots <= 0)
                {
                    return true;
                }

                const uint32_t remaining_cp = max_cp - used_cp;
                if (remaining_cp == 0)
                {
                    return true;
                }

                const int64_t threshold = best_utility - current_utility;
                if (threshold < 0)
                {
                    return false;
                }

                // Maintain the top 'remaining_slots' group marginal bounds.
                std::array<int64_t, CHARM_COUNT_MAX> top{};
                int top_count = 0;
                int64_t top_sum = 0;

                for (size_t g = start_group; g < groups.size(); g++)
                {
                    const auto& group = groups[g];
                    if (group.charm_power > remaining_cp)
                    {
                        continue;
                    }

                    int64_t group_delta = 0;
                    for (const int32_t option_id : group.options)
                    {
                        group_delta = std::max(group_delta, positive_marginal(options[option_id]));
                    }
                    if (group_delta <= 0)
                    {
                        continue;
                    }

                    if (top_count < remaining_slots)
                    {
                        int pos = top_count;
                        while (pos > 0 && top[pos - 1] < group_delta)
                        {
                            top[pos] = top[pos - 1];
                            pos--;
                        }
                        top[pos] = group_delta;
                        top_count++;
                        top_sum += group_delta;
                    }
                    else if (group_delta > top[top_count - 1])
                    {
                        top_sum += group_delta - top[top_count - 1];
                        int pos = top_count - 1;
                        while (pos > 0 && top[pos - 1] < group_delta)
                        {
                            top[pos] = top[pos - 1];
                            pos--;
                        }
                        top[pos] = group_delta;
                    }
                    else
                    {
                        continue;
                    }

                    // top_sum only grows as more groups are scanned. Once it is
                    // already above the threshold this branch cannot be pruned,
                    // so we can stop computing the bound early.
                    if (top_sum > threshold)
                    {
                        return false;
                    }
                }

                pruned_nodes++;
                return top_sum <= threshold;
            }

            void search(size_t next_group, int chosen, uint32_t used_cp, int64_t current_utility)
            {
                visited_nodes++;

                if (current_utility > best_utility)
                {
                    best_utility = current_utility;
                    best_options.fill(-1);
                    for (int i = 0; i < chosen; i++)
                    {
                        best_options[i] = current_options[i];
                    }
                }

                if (chosen >= (int)CHARM_COUNT_MAX || used_cp >= max_cp || next_group >= groups.size())
                {
                    return;
                }

                if (can_prune(next_group, chosen, used_cp, current_utility))
                {
                    return;
                }

                const auto& group = groups[next_group];

                if (used_cp + group.charm_power <= max_cp)
                {
                    for (const int32_t option_id : group.options)
                    {
                        const auto& option = options[option_id];
                        int64_t next_utility = current_utility;
                        apply_option(option, next_utility);
                        current_options[chosen] = option_id;
                        search(next_group + 1, chosen + 1, used_cp + group.charm_power, next_utility);
                        undo_option(option);
                    }
                }

                // Also allow skipping this group.
                search(next_group + 1, chosen, used_cp, current_utility);
            }

            void run_task(const fast_option& first_option, size_t next_group, uint32_t used_cp)
            {
                reset_stats();
                int64_t utility = 0;
                apply_option(first_option, utility);
                // current_options[0] is set by the caller or here
                search(next_group, 1, used_cp, utility);
            }
        };

        struct greedy_candidate
        {
            int64_t utility = 0;
            std::array<int32_t, CHARM_COUNT_MAX> options{};
            int count = 0;
        };

        auto run_greedy(
            const std::vector<fast_option>& options,
            const std::vector<fast_group>& groups,
            std::span<const int32_t> weights,
            size_t n_abilities,
            uint32_t max_cp,
            int strategy
        ) -> greedy_candidate
        {
            std::vector<int64_t> stats(n_abilities, 0);
            std::vector<uint8_t> used(groups.size(), 0);
            greedy_candidate result;
            result.options.fill(-1);
            uint32_t used_cp = 0;
            int64_t utility = 0;

            auto marginal = [&](const fast_option& option) -> int64_t {
                int64_t delta = 0;
                for (const auto& [ability, value] : option.entries)
                {
                    const int64_t old_stat = stats[ability];
                    const int64_t old_capped = std::min(old_stat, STAT_CAP);
                    const int64_t new_capped = std::min(old_stat + value, STAT_CAP);
                    delta += (new_capped - old_capped) * (int64_t)weights[ability];
                }
                return delta;
            };

            auto apply = [&](const fast_option& option) {
                for (const auto& [ability, value] : option.entries)
                {
                    stats[ability] += value;
                }
            };

            for (int step = 0; step < (int)CHARM_COUNT_MAX; step++)
            {
                int best_group = -1;
                int32_t best_option_id = -1;
                int64_t best_gain = 0;
                uint32_t best_cp = 1;

                for (size_t g = 0; g < groups.size(); g++)
                {
                    if (used[g] || used_cp + groups[g].charm_power > max_cp)
                    {
                        continue;
                    }

                    for (const int32_t option_id : groups[g].options)
                    {
                        const int64_t gain = marginal(options[option_id]);
                        if (gain <= 0)
                        {
                            continue;
                        }

                        bool better = false;
                        if (best_group < 0)
                        {
                            better = true;
                        }
                        else if (strategy == 0)
                        {
                            better = gain > best_gain;
                        }
                        else if (strategy == 1)
                        {
                            // Prefer gain per charm power.
                            const long double lhs = (long double)gain * (long double)best_cp;
                            const long double rhs = (long double)best_gain * (long double)groups[g].charm_power;
                            better = lhs > rhs || (lhs == rhs && gain > best_gain);
                        }
                        else
                        {
                            // Prefer gain per charm power squared.
                            const long double lhs = (long double)gain * (long double)best_cp * (long double)best_cp;
                            const long double rhs = (long double)best_gain * (long double)groups[g].charm_power * (long double)groups[g].charm_power;
                            better = lhs > rhs || (lhs == rhs && gain > best_gain);
                        }

                        if (better)
                        {
                            best_group = (int)g;
                            best_option_id = option_id;
                            best_gain = gain;
                            best_cp = groups[g].charm_power;
                        }
                    }
                }

                if (best_group < 0)
                {
                    break;
                }

                used[best_group] = 1;
                used_cp += groups[best_group].charm_power;
                apply(options[best_option_id]);
                utility += best_gain;
                result.options[result.count++] = best_option_id;
            }

            result.utility = utility;
            return result;
        }
    } // namespace

    auto evaluate_fast(const eval_config& config, const fast_tracing_config& trace) -> eval_result
    {
        auto [important_abilities, compact_charms, compact_weights] = prepare_data(config.charms, config.weights);

        if (important_abilities.empty() || compact_charms.empty())
        {
            if (trace.trace_stats)
            {
                trace.trace_stats(0, 0, false);
            }
            return {.utility_value = 0, .charms = {}};
        }

        bool can_use_fast_search = true;
        for (const int32_t weight : compact_weights)
        {
            if (weight < 0)
            {
                can_use_fast_search = false;
                break;
            }
        }

        // A zero cap turns the division in preprocessing into NaN/Inf, which is
        // undefined behavior when cast to int32. Keep the original algorithm in
        // that edge case, and also fall back if int32 stat accumulation could
        // overflow (the naive evaluator accumulates in int32).
        for (size_t ability = 0; ability < important_abilities.size() && can_use_fast_search; ability++)
        {
            if (EFFECT_CAPS.at(important_abilities[ability]) == 0)
            {
                can_use_fast_search = false;
                break;
            }
            int64_t max_abs = 0;
            for (const auto& charm : compact_charms)
            {
                max_abs = std::max<int64_t>(max_abs, std::abs((int64_t)charm.stats[ability]));
            }
            if (max_abs * (int64_t)CHARM_COUNT_MAX > (int64_t)INT32_MAX)
            {
                can_use_fast_search = false;
                break;
            }
        }

        // Negative weights make the capped objective non-concave, so keep the
        // exact exhaustive algorithm for those configs too.
        if (!can_use_fast_search)
        {
            if (trace.trace_stats)
            {
                trace.trace_stats(0, 0, true);
            }
            return evaluate_naive(config);
        }

        const size_t n_abilities = important_abilities.size();
        const size_t raw_charm_count = config.charms.size();

        std::vector<int> original_to_active(raw_charm_count, -1);
        for (size_t i = 0; i < compact_charms.size(); i++)
        {
            original_to_active[compact_charms[i].original_index] = (int)i;
        }

        std::vector<fast_option> options;
        std::vector<fast_group> groups;
        options.reserve(compact_charms.size() * 2);
        groups.reserve(compact_charms.size());

        std::vector<uint8_t> consumed(compact_charms.size(), 0);

        auto make_option = [&](const active_charm& charm) -> int32_t {
            fast_option option;
            option.original_index = charm.original_index;
            for (size_t ability = 0; ability < n_abilities; ability++)
            {
                const int32_t value = charm.stats[ability];
                if (value != 0)
                {
                    option.entries.emplace_back((uint16_t)ability, value);
                }
            }
            option.heuristic_value = option_solo_utility(option, compact_weights);
            const int32_t id = (int32_t)options.size();
            options.push_back(std::move(option));
            return id;
        };

        auto dominates = [&](const active_charm& better, const active_charm& worse) -> bool {
            for (size_t ability = 0; ability < n_abilities; ability++)
            {
                const int32_t w = compact_weights[ability];
                if (w > 0)
                {
                    if (better.stats[ability] < worse.stats[ability])
                    {
                        return false;
                    }
                }
                else if (w < 0)
                {
                    if (better.stats[ability] > worse.stats[ability])
                    {
                        return false;
                    }
                }
            }
            return true;
        };

        for (size_t i = 0; i < compact_charms.size(); i++)
        {
            if (consumed[i])
            {
                continue;
            }

            const auto& base = compact_charms[i];
            int upgrade_index = -1;
            if (base.has_upgrade)
            {
                const size_t upgrade_original = (size_t)base.original_index + 1;
                if (upgrade_original < raw_charm_count)
                {
                    const int candidate = original_to_active[upgrade_original];
                    if (candidate >= 0 && compact_charms[candidate].charm_power == base.charm_power)
                    {
                        upgrade_index = candidate;
                    }
                }
            }

            if (base.charm_power > config.max_cp)
            {
                consumed[i] = 1;
                if (upgrade_index >= 0)
                {
                    consumed[upgrade_index] = 1;
                }
                continue;
            }

            if (upgrade_index >= 0)
            {
                consumed[upgrade_index] = 1;
                const auto& upgrade = compact_charms[upgrade_index];
                const bool up_dom_base = dominates(upgrade, base);
                const bool base_dom_up = dominates(base, upgrade);

                if (up_dom_base && base_dom_up)
                {
                    // Identical utility contribution; keep the base (first) form.
                    fast_group group;
                    group.charm_power = base.charm_power;
                    group.options.push_back(make_option(base));
                    groups.push_back(std::move(group));
                }
                else if (up_dom_base)
                {
                    fast_group group;
                    group.charm_power = base.charm_power;
                    group.options.push_back(make_option(upgrade));
                    groups.push_back(std::move(group));
                }
                else if (base_dom_up)
                {
                    fast_group group;
                    group.charm_power = base.charm_power;
                    group.options.push_back(make_option(base));
                    groups.push_back(std::move(group));
                }
                else
                {
                    fast_group group;
                    group.charm_power = base.charm_power;
                    group.options.push_back(make_option(base));
                    group.options.push_back(make_option(upgrade));
                    groups.push_back(std::move(group));
                }
            }
            else
            {
                fast_group group;
                group.charm_power = base.charm_power;
                group.options.push_back(make_option(base));
                groups.push_back(std::move(group));
            }
            consumed[i] = 1;
        }

        // Sort options inside each group by solo heuristic, then sort groups by
        // their best option heuristic to reach strong incumbents earlier.
        for (auto& group : groups)
        {
            std::sort(group.options.begin(), group.options.end(), [&](int32_t a, int32_t b) {
                return better_option_order(options[a], options[b]);
            });
        }
        std::sort(groups.begin(), groups.end(), [&](const fast_group& a, const fast_group& b) {
            const auto& oa = options[a.options.front()];
            const auto& ob = options[b.options.front()];
            if (oa.heuristic_value != ob.heuristic_value)
            {
                return oa.heuristic_value > ob.heuristic_value;
            }
            if (a.charm_power != b.charm_power)
            {
                return a.charm_power < b.charm_power;
            }
            return oa.original_index < ob.original_index;
        });
        fast_solver solver{
            .weights = compact_weights,
            .options = options,
            .groups = groups,
            .max_cp = config.max_cp,
            .n_abilities = n_abilities,
        };

        // Build a good initial incumbent with a few greedy strategies.
        greedy_candidate best_greedy;
        for (int strategy = 0; strategy < 3; strategy++)
        {
            auto candidate = run_greedy(options, groups, compact_weights, n_abilities, config.max_cp, strategy);
            if (candidate.utility > best_greedy.utility)
            {
                best_greedy = candidate;
            }
        }
        solver.stats.assign(n_abilities, 0);
        solver.best_utility = best_greedy.utility;
        solver.best_options = best_greedy.options;
        solver.current_options.fill(-1);

        // Build top-level tasks: each task chooses the first selected group and
        // option; skipping earlier groups is implicit. This partitions all
        // non-empty subsets and gives a balanced parallel work queue.
        struct task
        {
            int32_t option_id{};
            size_t next_group{};
            uint32_t used_cp{};
        };
        std::vector<task> tasks;
        for (size_t g = 0; g < groups.size(); g++)
        {
            const auto& group = groups[g];
            if (group.charm_power > config.max_cp)
            {
                continue;
            }
            for (const int32_t option_id : group.options)
            {
                tasks.push_back({.option_id = option_id, .next_group = g + 1, .used_cp = group.charm_power});
            }
        }

        const size_t thread_count = std::max<size_t>(1, config.threads);

        if (thread_count <= 1)
        {
            for (const auto& task : tasks)
            {
                solver.reset_stats();
                int64_t utility = 0;
                solver.apply_option(options[task.option_id], utility);
                solver.current_options[0] = task.option_id;
                solver.search(task.next_group, 1, task.used_cp, utility);
            }
        }
        else
        {
            std::atomic<size_t> next_task = 0;
            std::vector<fast_solver> workers;
            std::vector<std::thread> threads;
            workers.reserve(thread_count);
            for (size_t i = 0; i < thread_count; i++)
            {
                fast_solver worker = solver;
                // Required because fast_solver holds stats/arrays; copy is cheap.
                workers.push_back(worker);
            }

            for (size_t i = 0; i < thread_count; i++)
            {
                threads.emplace_back([&, i]() {
                    auto& worker = workers[i];
                    while (true)
                    {
                        const size_t task_index = next_task.fetch_add(1);
                        if (task_index >= tasks.size())
                        {
                            return;
                        }
                        const auto& task = tasks[task_index];
                        worker.reset_stats();
                        int64_t utility = 0;
                        worker.apply_option(options[task.option_id], utility);
                        worker.current_options[0] = task.option_id;
                        worker.search(task.next_group, 1, task.used_cp, utility);
                    }
                });
            }

            for (auto& thread : threads)
            {
                thread.join();
            }

            for (const auto& worker : workers)
            {
                solver.visited_nodes += worker.visited_nodes;
                solver.pruned_nodes += worker.pruned_nodes;
                if (worker.best_utility > solver.best_utility)
                {
                    solver.best_utility = worker.best_utility;
                    solver.best_options = worker.best_options;
                }
            }
        }

        std::vector<charm_id> result_charms;
        result_charms.reserve(CHARM_COUNT_MAX);
        for (const int32_t option_id : solver.best_options)
        {
            if (option_id >= 0 && option_id < (int32_t)options.size())
            {
                result_charms.push_back(options[option_id].original_index);
            }
        }

        if (trace.trace_stats)
        {
            trace.trace_stats(solver.visited_nodes, solver.pruned_nodes, false);
        }

        return {
            .utility_value = solver.best_utility,
            .charms = std::move(result_charms),
        };
    }
} // namespace mtce
